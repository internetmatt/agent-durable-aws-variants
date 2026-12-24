import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CheckpointRecord, CheckpointStore } from "@agent-durable/contracts";
import {
  GuardedToolApprovalIntervention,
  TrajectoryRecorderHook,
} from "@agent-durable/variant-01-strands-harness";
import { LocalDurableReplayRunner } from "@agent-durable/variant-02-lambda-durable-loop";
import {
  createStrandsDurableWorkflow,
  pollWithDurableWait,
  runSpecialistPipeline,
} from "../src/index.ts";

class InMemoryCheckpointStore implements CheckpointStore {
  private readonly rows: Array<{ record: CheckpointRecord; payload: Record<string, unknown> }> = [];

  async put(record: CheckpointRecord, payload: Record<string, unknown>): Promise<CheckpointRecord> {
    this.rows.push({ record, payload });
    return record;
  }

  async get(tenantId: string, sessionId: string, checkpointId?: string) {
    const matching = this.rows.filter(
      (r) => r.record.tenantId === tenantId && r.record.sessionId === sessionId,
    );
    if (matching.length === 0) return null;
    if (!checkpointId) return matching[matching.length - 1]!;
    return matching.find((r) => r.record.checkpointId === checkpointId) ?? null;
  }

  async listHistory(tenantId: string, sessionId: string) {
    return this.rows
      .filter((r) => r.record.tenantId === tenantId && r.record.sessionId === sessionId)
      .map((r) => r.record);
  }
}

describe("Variant 07: Combined Strands Harness + AWS Lambda Durable Functions", () => {
  it("checkpoints model/tool steps, suspends on Strands intervention approval, and replays cleanly", async () => {
    let modelCalls = 0;
    let searchCalls = 0;
    let deployCalls = 0;
    let approvalPacket: { callbackId: string; scopeRevision: string } | null = null;

    const recorder = new TrajectoryRecorderHook();
    const store = new InMemoryCheckpointStore();

    const workflow = createStrandsDurableWorkflow({
      hooks: [recorder],
      interventions: [new GuardedToolApprovalIntervention(["deploy."])],
      checkpointStore: store,
      tools: {
        "repo.search": async ({ q }) => {
          searchCalls += 1;
          return { hits: [`sha:${String(q)}`] };
        },
        "deploy.prod": async ({ sha }) => {
          deployCalls += 1;
          return { deployed: sha };
        },
      },
      model: async (messages) => {
        modelCalls += 1;
        const hasSearch = messages.some((m) => m.toolName === "repo.search");
        const hasDeploy = messages.some((m) => m.toolName === "deploy.prod");
        if (!hasSearch) {
          return {
            text: "",
            tokensUsed: 100,
            toolCalls: [{ callId: "c1", toolName: "repo.search", args: { q: "release" } }],
          };
        }
        if (!hasDeploy) {
          return {
            text: "",
            tokensUsed: 110,
            toolCalls: [{ callId: "c2", toolName: "deploy.prod", args: { sha: "sha:release" } }],
          };
        }
        return { text: "Deployed sha:release after approval.", tokensUsed: 80 };
      },
      notifyApprover: async (packet) => {
        approvalPacket = { callbackId: packet.callbackId, scopeRevision: packet.scopeRevision };
      },
    });

    const runner = new LocalDurableReplayRunner();
    const event = {
      traceId: "trace-strands-dur-1",
      sessionId: "sess-1",
      tenantId: "acme",
      turn: 1,
      prompt: "Find release and deploy to prod",
    };

    const suspended = await runner.invoke(workflow, event);
    assert.equal(suspended.status, "suspended");
    assert.equal(searchCalls, 1);
    assert.equal(deployCalls, 0);
    assert.equal(modelCalls, 2);
    assert.ok(approvalPacket);

    runner.deliverCallbackSuccess(approvalPacket.callbackId, {
      approved: true,
      decidedBy: "operator@example.com",
      scopeRevision: approvalPacket.scopeRevision,
    });

    const done = await runner.invoke(workflow, event);
    assert.equal(done.status, "completed");
    assert.equal(done.result.status, "completed");
    assert.equal(done.result.output, "Deployed sha:release after approval.");
    assert.equal(searchCalls, 1);
    assert.equal(modelCalls, 3);
    assert.equal(deployCalls, 1);
    assert.equal(recorder.recordedSpans.length, 2);
    assert.deepEqual(
      recorder.recordedSpans.map((s) => s.toolName),
      ["repo.search", "deploy.prod"],
    );
  });

  it("self-heals when reviewer returns decision='revised' instead of terminating", async () => {
    const packets: Array<{ callbackId: string; action: string; scopeRevision: string }> = [];
    let stagingCalls = 0;

    const workflow = createStrandsDurableWorkflow({
      interventions: [new GuardedToolApprovalIntervention(["deploy."])],
      tools: {
        "deploy.prod": async () => ({ env: "prod" }),
        "deploy.staging": async () => {
          stagingCalls += 1;
          return { env: "staging" };
        },
      },
      model: async (messages) => {
        const sawRevision = messages.some((m) => m.role === "system" && m.content.includes("Use staging first"));
        const sawStaging = messages.some((m) => m.toolName === "deploy.staging");
        if (sawStaging) return { text: "Self-healed: deployed to staging." };
        if (sawRevision) {
          return {
            text: "",
            toolCalls: [{ callId: "c-stage", toolName: "deploy.staging", args: { sha: "v2" } }],
          };
        }
        return {
          text: "",
          toolCalls: [{ callId: "c-prod", toolName: "deploy.prod", args: { sha: "v2" } }],
        };
      },
      notifyApprover: async (packet) => {
        packets.push({ callbackId: packet.callbackId, action: packet.action, scopeRevision: packet.scopeRevision });
      },
    });

    const runner = new LocalDurableReplayRunner();
    const event = {
      traceId: "tr-self-heal",
      sessionId: "sess-heal",
      tenantId: "acme",
      turn: 1,
      prompt: "Ship v2",
    };

    // 1. Suspends on deploy.prod
    const s1 = await runner.invoke(workflow, event);
    assert.equal(s1.status, "suspended");
    assert.equal(packets[0]?.action, "deploy.prod");

    // 2. Reviewer sends "revised" feedback -> agent self-heals and proposes deploy.staging
    runner.deliverCallbackSuccess(packets[0]!.callbackId, {
      approved: false,
      decision: "revised",
      decidedBy: "reviewer@example.com",
      scopeRevision: packets[0]!.scopeRevision,
      note: "Use staging first",
    });

    const s2 = await runner.invoke(workflow, event);
    assert.equal(s2.status, "suspended");
    assert.equal(packets[1]?.action, "deploy.staging");

    // 3. Reviewer approves deploy.staging -> completes
    runner.deliverCallbackSuccess(packets[1]!.callbackId, {
      approved: true,
      decision: "approved",
      decidedBy: "reviewer@example.com",
      scopeRevision: packets[1]!.scopeRevision,
    });

    const done = await runner.invoke(workflow, event);
    assert.equal(done.status, "completed");
    assert.equal(done.result.status, "completed");
    assert.equal(done.result.revisionsHandled, 1);
    assert.equal(stagingCalls, 1);
    assert.equal(done.result.output, "Self-healed: deployed to staging.");
  });

  it("supports zero-idle durable polling and multi-agent specialist replay", async () => {
    const runner = new LocalDurableReplayRunner();
    let pollHits = 0;

    const pollingHandler = async (_event: object, durable: Parameters<typeof pollWithDurableWait>[0]) =>
      pollWithDurableWait(
        durable,
        "ci-check",
        async (attempt) => {
          pollHits += 1;
          return attempt >= 2 ? { done: true, value: "GREEN" } : { done: false };
        },
        { maxAttempts: 3, intervalMs: 5000 },
      );

    // Attempt 1 returns not-done and suspends on wait
    const r1 = await runner.invoke(pollingHandler, {});
    assert.equal(r1.status, "suspended");
    assert.equal(r1.kind, "wait");
    assert.equal(pollHits, 1);

    // Replay skips poll-1 and wait-1, runs poll-2 -> GREEN
    const r2 = await runner.invoke(pollingHandler, {});
    assert.equal(r2.status, "completed");
    assert.equal(r2.result.status, "completed");
    assert.equal(r2.result.value, "GREEN");
    assert.equal(pollHits, 2);

    // Multi-agent specialist pipeline skips completed parser stage on failure replay
    const pipeRunner = new LocalDurableReplayRunner();
    let parseRuns = 0;
    let failPolicyOnce = true;

    const pipeHandler = async (input: { raw: string }, durable: Parameters<typeof runSpecialistPipeline>[0]) =>
      runSpecialistPipeline(durable, { raw: input.raw, parsed: "", policyOk: false, summary: "" }, [
        {
          name: "parser-agent",
          run: async (s) => {
            parseRuns += 1;
            return { ...s, parsed: s.raw.toUpperCase() };
          },
        },
        {
          name: "policy-agent",
          run: async (s) => {
            if (failPolicyOnce) {
              failPolicyOnce = false;
              throw new Error("transient_policy_timeout");
            }
            return { ...s, policyOk: true };
          },
        },
        {
          name: "synthesizer-agent",
          run: async (s) => ({ ...s, summary: `${s.parsed}:approved=${s.policyOk}` }),
        },
      ]);

    await assert.rejects(() => pipeRunner.invoke(pipeHandler, { raw: "claim-42" }), /transient_policy_timeout/);
    assert.equal(parseRuns, 1);

    const pipeDone = await pipeRunner.invoke(pipeHandler, { raw: "claim-42" });
    assert.equal(pipeDone.status, "completed");
    assert.equal(pipeDone.result.summary, "CLAIM-42:approved=true");
    assert.equal(parseRuns, 1, "parser-agent must replay from checkpoint, not re-run");
  });
});
