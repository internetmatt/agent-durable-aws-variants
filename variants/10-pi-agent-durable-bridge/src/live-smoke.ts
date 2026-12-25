import { pathToFileURL } from "node:url";
import { createStrandsDurableWorkflow } from "@agent-durable/variant-07-strands-lambda-durable";
import {
  formatW3cTraceparent,
  resolveModelAdapterFromEnv,
  type CreditProviderName,
} from "./gateway-adapters.js";
import { createCodemodeToolHandler } from "./pi-codemode-adapter.js";
import {
  InMemoryPiDurableStorage,
  PiDurableCheckpointStore,
  PiDurableReplayRunner,
} from "./pi-durable-adapter.js";

export function parseCliArgs(argv: string[]): { provider?: CreditProviderName; prompt: string } {
  let provider: CreditProviderName | undefined;
  const promptParts: string[] = [];

  for (const arg of argv) {
    if (arg === "--") {
      continue;
    }
    if (arg.startsWith("--provider=")) {
      const value = arg.slice("--provider=".length).trim().toLowerCase();
      if (
        value === "litellm" ||
        value === "openrouter" ||
        value === "anthropic" ||
        value === "gemini" ||
        value === "colab"
      ) {
        provider = value;
      } else {
        throw new Error(
          `Unsupported --provider="${value}". Expected one of: litellm, openrouter, anthropic, gemini, colab`,
        );
      }
    } else {
      promptParts.push(arg);
    }
  }

  return {
    provider,
    prompt:
      promptParts.join(" ").trim() ||
      "Reply in one concise sentence confirming the durable Pi bridge smoke run worked.",
  };
}

/**
 * Runnable live smoke test against your existing credit / gateway lanes:
 *   OPENROUTER_API_KEY=... pnpm --filter @agent-durable/variant-10-pi-agent-durable-bridge smoke -- --provider=openrouter
 *   ANTHROPIC_API_KEY=...  pnpm --filter @agent-durable/variant-10-pi-agent-durable-bridge smoke -- --provider=anthropic
 *   GEMINI_API_KEY=...     pnpm --filter @agent-durable/variant-10-pi-agent-durable-bridge smoke -- --provider=gemini
 *   LITELLM_BASE_URL=...   pnpm --filter @agent-durable/variant-10-pi-agent-durable-bridge smoke -- --provider=litellm
 *   COLAB_API_BASE_URL=... pnpm --filter @agent-durable/variant-10-pi-agent-durable-bridge smoke -- --provider=colab
 */
async function main(): Promise<void> {
  const { provider, prompt } = parseCliArgs(process.argv.slice(2));

  const { toolHandler, codemodeToolSpec, getTrajectory } = createCodemodeToolHandler({
    tools: [
      {
        name: "ping",
        description: "Read-only health probe returning ok and current timestamp.",
        execute: async () => ({ ok: true, ts: new Date().toISOString() }),
      },
    ],
    createSandbox: (wrappedTools) => ({
      execute: async (code) => {
        const ping = wrappedTools.find((t) => t.name === "ping");
        const pingResult = ping ? await ping.execute({}, {}) : null;
        return {
          ok: true,
          value: { demoSandbox: true, codeBytes: code.length, ping: pingResult },
          output: [{ type: "text", text: "demo codemode sandbox executed ping()" }],
          calls: [{ tool: "ping", durationMs: 0, ok: true }],
        };
      },
    }),
  });

  const resolved = resolveModelAdapterFromEnv(process.env, {
    provider,
    tools: [codemodeToolSpec],
    tags: ["variant-10-smoke", "pi-bridge"],
  });

  if (!resolved) {
    console.error(
      [
        "No configured model lane found. Set one of:",
        "  - OPENROUTER_API_KEY (optional OPENROUTER_MODEL)",
        "  - LITELLM_BASE_URL   (optional LITELLM_API_KEY, LITELLM_MODEL)",
        "  - ANTHROPIC_API_KEY  (optional ANTHROPIC_MODEL)",
        "  - GEMINI_API_KEY     (optional GEMINI_MODEL)",
        "  - COLAB_API_BASE_URL (optional COLAB_API_KEY, COLAB_MODEL)",
      ].join("\n"),
    );
    process.exit(1);
  }

  const storage = new InMemoryPiDurableStorage();
  const runner = new PiDurableReplayRunner(storage);
  const checkpointStore = new PiDurableCheckpointStore(storage);

  const workflow = createStrandsDurableWorkflow({
    model: resolved.adapter,
    tools: {
      [codemodeToolSpec.name]: toolHandler,
    },
    checkpointStore,
    notifyApprover: async (packet) => {
      console.log("Approval requested:", packet);
    },
  });

  const sessionId = `pi-smoke-${Date.now()}`;
  const traceId = `trace-${sessionId}`;
  const result = await runner.invoke(sessionId, workflow, {
    traceId,
    sessionId,
    tenantId: "local-smoke",
    turn: 1,
    prompt,
  });

  const latestCheckpoint = await checkpointStore.get("local-smoke", sessionId);
  console.log(
    JSON.stringify(
      {
        provider: resolved.provider,
        model: resolved.modelName,
        traceId,
        w3cTraceparent: formatW3cTraceparent(traceId, `${sessionId}:1:${resolved.modelName}`),
        status: result.status,
        output: result.status === "completed" ? result.result.output : undefined,
        tokensUsed: latestCheckpoint?.payload.tokensUsed ?? 0,
        estimatedCostUsd: latestCheckpoint?.payload.estimatedCostUsd ?? 0,
        workflowTrajectory: result.status === "completed" ? result.result.trajectory : [],
        codemodeTrajectory: getTrajectory(),
      },
      null,
      2,
    ),
  );
}

const isDirectExecution =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
