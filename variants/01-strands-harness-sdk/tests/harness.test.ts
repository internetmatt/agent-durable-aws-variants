import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { scoreTrajectory } from "@agent-durable/contracts";
import {
  AgentHarness,
  BudgetGuardrailIntervention,
  GuardedToolApprovalIntervention,
  TrajectoryRecorderHook,
  createTurnContext,
} from "../src/index.ts";

describe("Variant 01: Strands Harness SDK pattern (Hooks vs Interventions)", () => {
  it("records ordered tool trajectory spans through observe-only hooks", async () => {
    const recorder = new TrajectoryRecorderHook();
    let step = 0;
    const harness = new AgentHarness({
      hooks: [recorder],
      tools: {
        "repo.search": ({ query }) => ({ matches: [`match:${String(query)}`] }),
        "repo.read": ({ file }) => ({ content: `body:${String(file)}` }),
      },
      model: () => {
        step += 1;
        if (step === 1) {
          return {
            text: "",
            tokensUsed: 120,
            toolCalls: [{ callId: "c1", toolName: "repo.search", args: { query: "durable" } }],
          };
        }
        if (step === 2) {
          return {
            text: "",
            tokensUsed: 140,
            toolCalls: [{ callId: "c2", toolName: "repo.read", args: { file: "handler.ts" } }],
          };
        }
        return { text: "Found durable handler.", tokensUsed: 90 };
      },
    });

    const ctx = createTurnContext();
    const res = await harness.runTurn(ctx, "Find the durable handler");
    assert.equal(res.status, "completed");
    assert.equal(res.output, "Found durable handler.");
    assert.equal(recorder.recordedSpans.length, 2);

    const trajectoryGrade = scoreTrajectory(
      recorder.recordedSpans.map((s) => s.toolName),
      ["repo.search", "repo.read"],
      "exact",
    );
    assert.equal(trajectoryGrade.passed, true);
  });

  it("pauses for HITL approval on guarded tools when no inline approver is attached", async () => {
    const harness = new AgentHarness({
      interventions: [new GuardedToolApprovalIntervention(["deploy.", "desktop."])],
      tools: {
        "deploy.prod": () => ({ deployed: true }),
      },
      model: () => ({
        text: "",
        toolCalls: [{ callId: "c-deploy", toolName: "deploy.prod", args: { sha: "abc123" } }],
      }),
    });

    const res = await harness.runTurn(createTurnContext(), "Deploy sha abc123");
    assert.equal(res.status, "awaiting_approval");
    assert.equal(res.pendingApproval?.approvalAction, "deploy.prod");
    assert.ok(res.pendingApproval?.scopeRevision);
  });

  it("blocks turns when budget guardrail is exceeded", async () => {
    const harness = new AgentHarness({
      interventions: [new BudgetGuardrailIntervention({ maxTokens: 100 })],
      model: () => ({ text: "Should not run" }),
    });

    const ctx = createTurnContext({ tokensUsed: 150 });
    const res = await harness.runTurn(ctx, "Keep going");
    assert.equal(res.status, "blocked");
    assert.match(res.blockedReason ?? "", /Token budget exceeded/);
  });
});
