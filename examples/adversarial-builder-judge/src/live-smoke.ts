import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import { LocalDurableReplayRunner } from "@agent-durable/variant-02-lambda-durable-loop";
import { createDurableAdversarialLoop } from "./index.js";

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function normalizeChatCompletionsUrl(baseUrl: string): string {
  const trimmed = stripTrailingSlashes(baseUrl.trim());
  if (trimmed.endsWith("/chat/completions")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/chat/completions`;
  return `${trimmed}/v1/chat/completions`;
}

export function assertAdversarialSmokePassed(result: {
  status: string;
  rounds: readonly unknown[];
  receipt: { accepted: boolean };
}): void {
  if (result.status !== "passed" || result.receipt.accepted !== true) {
    throw new Error(
      `Adversarial smoke failed: status=${result.status}, accepted=${String(result.receipt.accepted)}, rounds=${result.rounds.length}`,
    );
  }
}

function formatW3cTraceparent(traceId: string, spanSeed: string): string {
  const compact = traceId.replace(/-/g, "").toLowerCase();
  const traceHex =
    /^[0-9a-f]{32}$/.test(compact) && !/^0+$/.test(compact)
      ? compact
      : crypto.createHash("sha256").update(traceId).digest("hex").slice(0, 32);
  const rawSpanHex = crypto.createHash("sha256").update(spanSeed).digest("hex").slice(0, 16);
  const spanHex = /^0+$/.test(rawSpanHex) ? "0000000000000001" : rawSpanHex;
  return `00-${traceHex}-${spanHex}-01`;
}

/**
 * Zero-extra-dependency live smoke test for the durable adversarial builder -> judge loop
 * against any OpenAI-compatible local gateway.
 *
 * Usage:
 *   LITELLM_BASE_URL=http://127.0.0.1:8000 LITELLM_MODEL=default \
 *     pnpm --filter @agent-durable/example-adversarial-loop smoke
 */
async function main(): Promise<void> {
  const baseUrl = process.env.LITELLM_BASE_URL || process.env.OPENAI_BASE_URL;
  const apiKey = process.env.LITELLM_API_KEY || process.env.OPENAI_API_KEY;
  const model = process.env.LITELLM_MODEL || process.env.OPENAI_MODEL || "default";

  if (!baseUrl) {
    console.error(
      "Set LITELLM_BASE_URL or OPENAI_BASE_URL (optional LITELLM_API_KEY/OPENAI_API_KEY, LITELLM_MODEL/OPENAI_MODEL).",
    );
    process.exit(1);
  }

  const endpoint = normalizeChatCompletionsUrl(baseUrl);
  const taskId = `adv-smoke-${Date.now()}`;
  const traceId = `trace-${taskId}`;
  let callIndex = 0;

  const complete = async (
    targetModel: string,
    role: "builder" | "judge",
    prompt: string,
  ): Promise<string> => {
    callIndex += 1;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      traceparent: formatW3cTraceparent(traceId, `${taskId}:${callIndex}:${role}`),
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const systemPrompt =
      role === "judge"
        ? "You are a strict independent verifier. Start the first line with PASS if the candidate meets the DoD, otherwise start the first line with FAIL and explain why."
        : "You are a concise builder. Follow the instructions and definition of done exactly.";

    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: targetModel,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: prompt },
        ],
        stream: false,
      }),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`Gateway HTTP ${res.status} during ${role} turn: ${detail.slice(0, 240)}`);
    }

    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return data.choices?.[0]?.message?.content?.trim() ?? "";
  };

  const loop = createDurableAdversarialLoop({ complete });
  const runner = new LocalDurableReplayRunner();
  const run = await runner.invoke(loop, {
    taskId,
    prompt:
      "Write one concise sentence confirming the durable adversarial local loop works, and include the exact token DURABLE_OK.",
    definitionOfDone:
      "A concise confirmation sentence that contains the exact token DURABLE_OK.",
    maxRounds: 2,
    builderModel: model,
    judgeModel: model,
  });

  if (run.status !== "completed") {
    throw new Error(`Expected completed adversarial loop run, got ${run.status}`);
  }
  const result = run.result;

  const lastRound = result.rounds.at(-1);
  console.log(
    JSON.stringify(
      {
        traceId,
        w3cTraceparent: formatW3cTraceparent(traceId, `${taskId}:1:builder`),
        model,
        status: result.status,
        roundsCount: result.rounds.length,
        passedFirstTry: result.receipt.passedFirstTry,
        builder: result.receipt.builder,
        verifier: result.receipt.verifier,
        finalBuilderOutput: lastRound?.builderOutput ?? "",
        finalJudgeOutput: lastRound?.judgeOutput ?? "",
      },
      null,
      2,
    ),
  );
  assertAdversarialSmokePassed(result);
}

const isDirectExecution =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
