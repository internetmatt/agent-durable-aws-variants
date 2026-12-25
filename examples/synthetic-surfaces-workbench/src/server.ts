import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  SyntheticWorkbenchEngine,
  type DecideApprovalInput,
  type LinearIntakeInput,
  type StartRunInput,
  type VoiceActionInput,
} from "./engine.js";
import { renderWorkbenchHtml } from "./ui.js";

function loadDotEnvFiles(): void {
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const candidates = [
    path.join(pkgRoot, ".env"),
    path.join(pkgRoot, ".env.local"),
    path.join(process.cwd(), ".env"),
    path.join(process.cwd(), ".env.local"),
  ];
  const seen = new Set<string>();
  for (const filePath of candidates) {
    if (seen.has(filePath) || !fs.existsSync(filePath)) continue;
    seen.add(filePath);
    const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readRawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = (await readRawBody(req)).trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

/**
 * Creates the local loopback HTTP + SSE server for the Synthetic Multi-Surface Workbench.
 * Tracks open SSE clients so `server.close()` terminates promptly in tests and shutdown.
 */
export function createWorkbenchServer(options: { engine?: SyntheticWorkbenchEngine } = {}): {
  server: http.Server;
  engine: SyntheticWorkbenchEngine;
} {
  const engine = options.engine ?? new SyntheticWorkbenchEngine();
  const sseClients = new Set<ServerResponse>();

  const unsubscribe = engine.subscribe((snapshot) => {
    const frame = `data: ${JSON.stringify(snapshot)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  });

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    try {
      if (method === "GET" && url.pathname === "/") {
        const html = renderWorkbenchHtml();
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-length": Buffer.byteLength(html),
        });
        res.end(html);
        return;
      }

      if (method === "GET" && (url.pathname === "/health" || url.pathname === "/healthz")) {
        const snap = engine.getSnapshot();
        sendJson(res, 200, {
          ok: true,
          targetRepo: snap.targetRepo,
          connectors: snap.connectors,
        });
        return;
      }

      if (method === "GET" && url.pathname === "/api/state") {
        sendJson(res, 200, engine.getSnapshot());
        return;
      }

      if (method === "GET" && url.pathname === "/api/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write(`data: ${JSON.stringify(engine.getSnapshot())}\n\n`);
        sseClients.add(res);
        req.on("close", () => {
          sseClients.delete(res);
        });
        return;
      }

      if (method === "POST" && url.pathname === "/api/runs/start") {
        const body = (await readJsonBody(req)) as unknown as StartRunInput;
        const run = await engine.startRun(body);
        sendJson(res, 200, { run, state: engine.getSnapshot() });
        return;
      }

      if (method === "POST" && url.pathname === "/api/approvals/decide") {
        const body = (await readJsonBody(req)) as unknown as DecideApprovalInput;
        const result = await engine.decideApproval(body);
        const statusCode = result.reason === "synthetic_approval_disabled_in_live_mode" ? 403 : 200;
        sendJson(res, statusCode, { ...result, state: engine.getSnapshot() });
        return;
      }

      if (method === "POST" && url.pathname === "/api/approvals/expire") {
        const result = await engine.sweepExpiredApprovals();
        sendJson(res, 200, { ...result, state: engine.getSnapshot() });
        return;
      }

      if (method === "POST" && url.pathname === "/api/intake/linear") {
        const body = (await readJsonBody(req)) as unknown as LinearIntakeInput;
        const result = await engine.triggerLinearIntake(body);
        sendJson(res, 200, { ...result, state: engine.getSnapshot() });
        return;
      }

      if (method === "POST" && url.pathname === "/api/slack/actions") {
        const rawBody = await readRawBody(req);
        const signatureHeader =
          typeof req.headers["x-slack-signature"] === "string"
            ? req.headers["x-slack-signature"]
            : undefined;
        const timestampHeader = Number(req.headers["x-slack-request-timestamp"] ?? 0);
        const result = await engine.handleRawSlackWebhook({
          rawBody,
          timestampSeconds: timestampHeader,
          signatureHeader,
        });
        if (result.signatureValid && result.responseUrl && result.ephemeralText) {
          sendJson(res, 200, {
            response_type: "ephemeral",
            replace_original: false,
            text: result.ephemeralText,
          });
          return;
        }
        sendJson(res, result.accepted ? 200 : 403, { ...result, state: engine.getSnapshot() });
        return;
      }

      if (method === "POST" && url.pathname === "/api/webhooks/linear") {
        const rawBody = await readRawBody(req);
        const signatureHeader =
          typeof req.headers["linear-signature"] === "string"
            ? req.headers["linear-signature"]
            : undefined;
        const result = await engine.handleRawLinearWebhook({
          rawBody,
          signatureHeader,
        });
        sendJson(res, result.signatureValid ? 200 : 403, {
          ...result,
          state: engine.getSnapshot(),
        });
        return;
      }

      if (method === "POST" && url.pathname === "/api/voice/action") {
        const body = (await readJsonBody(req)) as unknown as VoiceActionInput;
        const result = engine.handleVoiceAction(body);
        sendJson(res, 200, { ...result, state: engine.getSnapshot() });
        return;
      }

      if (method === "POST" && url.pathname === "/api/messages/post") {
        const body = await readJsonBody(req);
        engine.postChannelMessage({
          surface: body.surface === "discord" ? "discord" : "slack",
          channel: String(body.channel ?? "approvals"),
          author: typeof body.author === "string" ? body.author : undefined,
          text: String(body.text ?? ""),
        });
        sendJson(res, 200, { ok: true, state: engine.getSnapshot() });
        return;
      }

      if (method === "POST" && url.pathname === "/api/notifications/read") {
        const body = await readJsonBody(req);
        engine.markNotificationsRead(typeof body.id === "string" ? body.id : undefined);
        sendJson(res, 200, { ok: true, state: engine.getSnapshot() });
        return;
      }

      if (method === "POST" && url.pathname === "/api/memory/add") {
        const body = await readJsonBody(req);
        const note = engine.addMemory({
          namespace: String(body.namespace ?? "general"),
          text: String(body.text ?? ""),
        });
        sendJson(res, 200, { note, state: engine.getSnapshot() });
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      console.error("Workbench request error:", err instanceof Error ? err.message : "unknown");
      sendJson(res, 400, { error: "bad_request" });
    }
  });

  server.on("close", () => {
    unsubscribe();
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // already closed
      }
    }
    sseClients.clear();
  });

  return { server, engine };
}

const isDirectExecution =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  loadDotEnvFiles();
  const port = Number(process.env.PORT ?? 4899);
  const { server, engine } = createWorkbenchServer();
  server.listen(port, "127.0.0.1", () => {
    const snap = engine.getSnapshot();
    console.log(
      `Synthetic Multi-Surface Workbench running at http://127.0.0.1:${port} ` +
        `(target=${snap.targetRepo.ownerRepo}:${snap.targetRepo.filePath}, ` +
        `slack=${snap.connectors.slack.mode}, linear=${snap.connectors.linear.mode}, github=${snap.connectors.github.mode})`,
    );
  });
}
