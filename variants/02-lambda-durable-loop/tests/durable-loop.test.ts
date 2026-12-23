import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ApprovalDecisionPayload } from "@agent-durable/contracts";
import {
  LocalDurableReplayRunner,
  createDurableAgentWorkflow,
} from "../src/index.ts";

describe("Variant 02: AWS Lambda Durable Functions checkpoint/replay loop", () => {
  it("suspends on HITL callback and replays without re-running completed steps", async () => {
    let planCalls = 0;
    let notifyCalls = 0;
    let executeCalls = 0;
    let capturedCallback: { callbackId: string; scopeRevision: string } | null = null;

    const workflow = createDurableAgentWorkflow({
      planAction: async () => {
        planCalls += 1;
        return { action: "deploy.release", params: { env: "prod", sha: "deadbeef" } };
      },
      notifyApprover: async (packet) => {
        notifyCalls += 1;
        capturedCallback = { callbackId: packet.callbackId, scopeRevision: packet.scopeRevision };
      },
      executeAction: async (action, params) => {
        executeCalls += 1;
        return { action, applied: true, params };
      },
      synthesize: async (_prompt, res) => `Applied ${String(res.action)}`,
    });

    const runner = new LocalDurableReplayRunner();
    const event = {
      taskId: "task-1",
      tenantId: "acme",
      prompt: "Promote release deadbeef",
      requireApprovalForAction: "deploy.",
    };

    // First invocation: runs plan-action, sends callback packet, suspends with zero idle compute.
    const first = await runner.invoke(workflow, event);
    assert.equal(first.status, "suspended");
    assert.equal(first.kind, "callback");
    assert.equal(planCalls, 1);
    assert.equal(notifyCalls, 1);
    assert.equal(executeCalls, 0);
    assert.ok(capturedCallback);

    // Operator calls SendDurableExecutionCallbackSuccess with matching scopeRevision.
    const approval: ApprovalDecisionPayload = {
      approved: true,
      decidedBy: "operator@example.com",
      scopeRevision: capturedCallback.scopeRevision,
    };
    runner.deliverCallbackSuccess(capturedCallback.callbackId, approval);

    // Replay invocation: skips plan-action and notifyApprover, executes tool + synthesis.
    const resumed = await runner.invoke(workflow, event);
    assert.equal(resumed.status, "completed");
    assert.equal(resumed.result.status, "completed");
    assert.equal(resumed.result.approvedBy, "operator@example.com");
    assert.equal(resumed.result.output, "Applied deploy.release");
    assert.equal(planCalls, 1, "plan-action must be replayed from checkpoint, not re-executed");
    assert.equal(notifyCalls, 1, "approval notification must only fire once");
    assert.equal(executeCalls, 1);
  });

  it("rejects execution if callback scopeRevision does not match the checkpointed plan", async () => {
    let capturedCallbackId = "";
    let executeCalls = 0;

    const workflow = createDurableAgentWorkflow({
      planAction: async () => ({ action: "deploy.release", params: { sha: "abc" } }),
      notifyApprover: async (packet) => {
        capturedCallbackId = packet.callbackId;
      },
      executeAction: async () => {
        executeCalls += 1;
        return {};
      },
      synthesize: async () => "done",
    });

    const runner = new LocalDurableReplayRunner();
    const event = {
      taskId: "task-2",
      tenantId: "acme",
      prompt: "Deploy",
      requireApprovalForAction: "deploy.",
    };

    const suspended = await runner.invoke(workflow, event);
    assert.equal(suspended.status, "suspended");

    runner.deliverCallbackSuccess(capturedCallbackId, {
      approved: true,
      decidedBy: "operator@example.com",
      scopeRevision: "tampered-revision",
    });

    const resumed = await runner.invoke(workflow, event);
    assert.equal(resumed.status, "completed");
    assert.equal(resumed.result.status, "rejected");
    assert.match(resumed.result.reason ?? "", /scopeRevision mismatch/);
    assert.equal(executeCalls, 0);
  });
});
