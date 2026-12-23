import {
  createAnthropicModelAdapter,
  createGeminiModelAdapter,
  createOpenAICompatModelAdapter,
  GuardedToolApprovalIntervention,
} from "@agent-durable/variant-01-strands-harness";
import { LocalDurableReplayRunner } from "@agent-durable/variant-02-lambda-durable-loop";
import { createStrandsDurableWorkflow } from "@agent-durable/variant-07-strands-lambda-durable";
import { ProjectoSdkClient, ProjectoSupplyChainHook } from "./index.js";

/**
 * Zero-AWS-cost local smoke runner using your Google AI Studio (GEMINI_API_KEY),
 * Anthropic (ANTHROPIC_API_KEY), or OpenAI-compatible local gateway (OPENAI_BASE_URL),
 * optionally streaming OTel + supply-chain spans to a local Projecto server (PROJECTO_API_URL).
 *
 * Usage:
 *   GEMINI_API_KEY=... npx tsx variants/08-projecto-sdk/src/live-smoke.ts
 *   ANTHROPIC_API_KEY=... npx tsx variants/08-projecto-sdk/src/live-smoke.ts
 */
async function main(): Promise<void> {
  const model = process.env.GEMINI_API_KEY
    ? createGeminiModelAdapter({
        apiKey: process.env.GEMINI_API_KEY,
        model: process.env.GEMINI_MODEL ?? "gemini-2.5-flash",
      })
    : process.env.ANTHROPIC_API_KEY
      ? createAnthropicModelAdapter({
          apiKey: process.env.ANTHROPIC_API_KEY,
          model: process.env.ANTHROPIC_MODEL ?? "claude-sonnet-4-20250514",
        })
      : process.env.OPENAI_BASE_URL
        ? createOpenAICompatModelAdapter({
            baseUrl: process.env.OPENAI_BASE_URL,
            model: process.env.OPENAI_MODEL ?? "default",
            apiKey: process.env.OPENAI_API_KEY,
          })
        : null;

  if (!model) {
    console.error("Set GEMINI_API_KEY, ANTHROPIC_API_KEY, or OPENAI_BASE_URL to run live smoke.");
    process.exit(1);
  }

  const hooks = [];
  if (process.env.PROJECTO_API_URL) {
    const sdk = new ProjectoSdkClient({
      baseUrl: process.env.PROJECTO_API_URL,
      token: process.env.PROJECTO_API_TOKEN,
      project: "live-credits-smoke",
    });
    hooks.push(new ProjectoSupplyChainHook(sdk));
  }

  const workflow = createStrandsDurableWorkflow({
    model,
    hooks,
    interventions: [new GuardedToolApprovalIntervention(["deploy."])],
    tools: {},
    notifyApprover: async (packet) => {
      console.log("HITL approval requested:", packet);
    },
  });

  const runner = new LocalDurableReplayRunner();
  const result = await runner.invoke(workflow, {
    traceId: `smoke-${Date.now()}`,
    sessionId: "smoke-session",
    tenantId: "dev",
    turn: 1,
    prompt: process.argv.slice(2).join(" ") || "Reply with one sentence confirming durable replay works.",
  });

  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
