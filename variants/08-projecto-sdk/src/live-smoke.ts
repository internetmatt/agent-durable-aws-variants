import {
  createAnthropicModelAdapter,
  createGeminiModelAdapter,
  createOpenAICompatModelAdapter,
  formatW3cTraceparent,
  GuardedToolApprovalIntervention,
} from "@agent-durable/variant-01-strands-harness";
import { LocalDurableReplayRunner } from "@agent-durable/variant-02-lambda-durable-loop";
import { createStrandsDurableWorkflow } from "@agent-durable/variant-07-strands-lambda-durable";
import { ProjectoSdkClient, ProjectoSupplyChainHook } from "./index.js";

/**
 * Zero-AWS-cost local smoke runner using an OpenAI-compatible local gateway
 * (OPENAI_BASE_URL / LITELLM_BASE_URL), Google AI Studio (GEMINI_API_KEY), or
 * Anthropic (ANTHROPIC_API_KEY), optionally streaming OTel + supply-chain spans
 * to a local Projecto server (PROJECTO_API_URL).
 *
 * Usage:
 *   OPENAI_BASE_URL=http://127.0.0.1:8000 pnpm --filter @agent-durable/variant-08-projecto-sdk smoke
 *   GEMINI_API_KEY=... pnpm --filter @agent-durable/variant-08-projecto-sdk smoke
 *   ANTHROPIC_API_KEY=... pnpm --filter @agent-durable/variant-08-projecto-sdk smoke
 */
async function main(): Promise<void> {
  const gatewayUrl = process.env.OPENAI_BASE_URL || process.env.LITELLM_BASE_URL;
  const gatewayKey = process.env.OPENAI_API_KEY || process.env.LITELLM_API_KEY;
  const gatewayModel = process.env.OPENAI_MODEL || process.env.LITELLM_MODEL || "default";

  let modelName = "";
  const model = gatewayUrl
    ? ((modelName = gatewayModel),
      createOpenAICompatModelAdapter({
        baseUrl: gatewayUrl,
        model: gatewayModel,
        apiKey: gatewayKey,
      }))
    : process.env.GEMINI_API_KEY
      ? ((modelName = process.env.GEMINI_MODEL ?? "gemini-2.5-flash"),
        createGeminiModelAdapter({
          apiKey: process.env.GEMINI_API_KEY,
          model: modelName,
        }))
      : process.env.ANTHROPIC_API_KEY
        ? ((modelName = process.env.ANTHROPIC_MODEL ?? "claude-sonnet-4-20250514"),
          createAnthropicModelAdapter({
            apiKey: process.env.ANTHROPIC_API_KEY,
            model: modelName,
          }))
        : null;

  if (!model) {
    console.error(
      "Set OPENAI_BASE_URL/LITELLM_BASE_URL, GEMINI_API_KEY, or ANTHROPIC_API_KEY to run live smoke.",
    );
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
  const traceId = `smoke-${Date.now()}`;
  const result = await runner.invoke(workflow, {
    traceId,
    sessionId: "smoke-session",
    tenantId: "dev",
    turn: 1,
    prompt: process.argv.slice(2).join(" ") || "Reply with one sentence confirming durable replay works.",
  });

  console.log(
    JSON.stringify(
      {
        traceId,
        model: modelName,
        w3cTraceparent: formatW3cTraceparent(traceId, `smoke-session:1:${modelName}`),
        result,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
