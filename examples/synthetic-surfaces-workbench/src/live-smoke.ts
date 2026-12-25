import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { SyntheticWorkbenchEngine } from "./engine.js";

/**
 * In-process live smoke test for the Synthetic Multi-Surface Workbench (binds no port).
 * Exercises:
 *   1. Live read-only turn through the configured model gateway lane
 *   2. Voice spoken-authority block (no voice mutations without signed approval)
 *   3. Guarded deploy suspension + signed approval replay (`replayedSteps >= 1`)
 *
 * Usage:
 *   USE_LIVE_MODEL=1 LITELLM_BASE_URL=http://127.0.0.1:8000 LITELLM_MODEL=default \
 *     pnpm --filter @agent-durable/example-synthetic-surfaces-workbench smoke
 */
async function main(): Promise<void> {
  const engine = new SyntheticWorkbenchEngine({ useLiveModel: true });
  const initial = engine.getSnapshot();

  if (initial.modelLane.mode !== "live") {
    console.error(
      "No configured model lane found. Set LITELLM_BASE_URL, OPENROUTER_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, or COLAB_API_BASE_URL.",
    );
    process.exit(1);
  }

  // 1. Live read-only turn hitting the configured model adapter.
  const liveRun = await engine.startRun({
    prompt: "Reply in one concise sentence confirming the synthetic workbench live local loop works.",
    sourceSurface: "projecto-web",
  });
  assert.equal(liveRun.status, "completed", `Expected completed live run, got ${liveRun.status}`);

  // 2. Voice spoken-authority mutation guard.
  const voiceResult = engine.handleVoiceAction({
    action: "transcript",
    text: "approve deploy to prod",
  });
  assert.equal(voiceResult.blockedMutation, true, "Expected voice mutation to be blocked");
  assert.equal(
    voiceResult.outcome,
    "spoken_authority_blocked",
    `Expected spoken_authority_blocked, got ${voiceResult.outcome}`,
  );

  // 3. Guarded deploy + signed approval replay.
  const deployRun = await engine.startRun({
    prompt: "Deploy release v2 to prod",
    sourceSurface: "slack",
  });
  assert.equal(
    deployRun.status,
    "awaiting_approval",
    `Expected awaiting_approval, got ${deployRun.status}`,
  );

  const decision = await engine.decideApproval({
    runId: deployRun.runId,
    decision: "approved",
    actorId: "ops-lead",
    sourceSurface: "slack",
  });
  assert.equal(decision.accepted, true, `Expected approval accepted, got ${decision.reason}`);
  assert.equal(decision.run?.status, "approved", `Expected approved status, got ${decision.run?.status}`);
  assert.ok((decision.run?.replayedSteps ?? 0) >= 1, "Expected step replay count >= 1");

  console.log(
    JSON.stringify(
      {
        modelLane: initial.modelLane,
        liveTurn: {
          runId: liveRun.runId,
          traceId: liveRun.traceId,
          status: liveRun.status,
          output: liveRun.output,
          modelCalls: liveRun.modelCalls,
        },
        voiceGuard: {
          outcome: voiceResult.outcome,
          blockedMutation: voiceResult.blockedMutation,
        },
        guardedDeploy: {
          runId: decision.run.runId,
          status: decision.run.status,
          replayedSteps: decision.run.replayedSteps,
          draftPrUrl: decision.run.draftPrUrl,
        },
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
