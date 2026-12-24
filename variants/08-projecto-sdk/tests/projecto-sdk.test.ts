import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AgentHarness,
  GuardedToolApprovalIntervention,
  createTurnContext,
} from "@agent-durable/variant-01-strands-harness";
import { LocalDurableReplayRunner } from "@agent-durable/variant-02-lambda-durable-loop";
import { createStrandsDurableWorkflow } from "@agent-durable/variant-07-strands-lambda-durable";
import {
  ProjectoSdkClient,
  ProjectoSupplyChainHook,
  createProjectoApprovalNotifier,
  type FetchLike,
} from "../src/index.ts";

function createFakeProjectoServer() {
  const calls: Array<{ method: string; url: string; body: Record<string, unknown> | undefined }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({ method: init?.method ?? "GET", url, body });
    return {
      ok: true,
      status: 200,
      async json() {
        if (url.endsWith("/api/projecto/approvals")) {
          return { id: "appr-1", status: "pending", scopeRevision: body?.scopeRevision };
        }
        return body ?? { ok: true };
      },
      async text() {
        return "ok";
      },
    };
  };
  return { calls, fetchImpl };
}

describe("Variant 08: Using Projecto as an SDK", () => {
  it("runs a pure Projecto SDK harness streaming ordered tool spans (no AWS)", async () => {
    const server = createFakeProjectoServer();
    const sdk = new ProjectoSdkClient({
      baseUrl: "http://127.0.0.1:8080",
      project: "sdk-demo",
      fetchImpl: server.fetchImpl,
    });

    let step = 0;
    const hook = new ProjectoSupplyChainHook(sdk);
    const harness = new AgentHarness({
      hooks: [hook],
      tools: {
        "docs.lookup": () => ({ found: true }),
      },
      model: () => {
        step += 1;
        if (step === 1) {
          return {
            text: "",
            tokensUsed: 90,
            toolCalls: [{ callId: "t1", toolName: "docs.lookup", args: { topic: "durable" } }],
          };
        }
        return { text: "Checked docs.", tokensUsed: 50 };
      },
    });

    const result = await harness.runTurn(createTurnContext({ traceId: "tr-sdk-1" }), "Check durable docs");
    assert.equal(result.status, "completed");

    const txCalls = server.calls.filter((c) => c.url.endsWith("/api/supply-chain/transaction"));
    assert.equal(txCalls.length, 2, "emits tool.span and turn.complete metadata rows");
    assert.equal(txCalls[0]?.body?.kind, "tool.span");
    assert.equal(txCalls[1]?.body?.kind, "turn.complete");
    assert.deepEqual((txCalls[1]?.body?.meta as { toolSequence: string[] }).toolSequence, ["docs.lookup"]);
    assert.equal(hook.otelSpans.length, 1, "mirrors standard OTel tool span for Strands Evals");
    assert.equal(hook.otelSpans[0]?.attributes["gen_ai.tool.name"], "docs.lookup");
  });

  it("bridges AWS Lambda Durable HITL callbacks and OutcomeReceipts into Projecto SDK", async () => {
    const server = createFakeProjectoServer();
    const sdk = new ProjectoSdkClient({
      baseUrl: "http://127.0.0.1:8080",
      project: "aws-plus-projecto-sdk",
      fetchImpl: server.fetchImpl,
    });

    const workflow = createStrandsDurableWorkflow({
      hooks: [new ProjectoSupplyChainHook(sdk)],
      interventions: [new GuardedToolApprovalIntervention(["deploy."])],
      tools: {
        "deploy.staging": async ({ sha }) => ({ ok: true, sha }),
      },
      model: async (messages) => {
        if (!messages.some((m) => m.toolName === "deploy.staging")) {
          return {
            text: "",
            tokensUsed: 120,
            toolCalls: [{ callId: "c1", toolName: "deploy.staging", args: { sha: "v1.2.3" } }],
          };
        }
        return { text: "Deployed v1.2.3 to staging.", tokensUsed: 60 };
      },
      notifyApprover: createProjectoApprovalNotifier(sdk),
    });

    const runner = new LocalDurableReplayRunner();
    const event = {
      traceId: "tr-hybrid-1",
      sessionId: "sess-hybrid-1",
      tenantId: "acme",
      turn: 1,
      prompt: "Deploy v1.2.3 to staging",
    };

    const suspended = await runner.invoke(workflow, event);
    assert.equal(suspended.status, "suspended");

    const approvalCall = server.calls.find((c) => c.url.endsWith("/api/projecto/approvals"));
    assert.ok(approvalCall, "Lambda Durable callback registered an approval packet in Projecto SDK");
    const packet = approvalCall.body?.packet as { callbackId: string };
    const scopeRevision = String(approvalCall.body?.scopeRevision);

    runner.deliverCallbackSuccess(packet.callbackId, {
      approved: true,
      decidedBy: "operator@example.com",
      scopeRevision,
    });

    const done = await runner.invoke(workflow, event);
    assert.equal(done.status, "completed");
    assert.equal(done.result.output, "Deployed v1.2.3 to staging.");

    await sdk.recordOutcomeReceipt({
      receiptId: "rcpt-hybrid-1",
      taskId: "task-hybrid-1",
      taskClass: "ops",
      harness: "strands-lambda-durable",
      model: "claude-sonnet",
      builder: "durable-agent",
      verifier: "operator@example.com",
      passedFirstTry: true,
      accepted: true,
      reviewFindings: 0,
      tokens: 180,
      costUsd: 0.001,
      latencyMs: 250,
      trajectory: done.result.trajectory,
      recordedAt: new Date().toISOString(),
    });

    const receiptCall = server.calls.find((c) => c.url.endsWith("/api/projecto/harness-sessions/receipts"));
    assert.ok(receiptCall, "verified OutcomeReceipt recorded via Projecto SDK");
    assert.equal(
      server.calls.filter(
        (c) => c.url.endsWith("/api/supply-chain/transaction") && c.body?.kind === "tool.span",
      ).length,
      1,
    );
  });

  it("exposes Projecto local infra health, batch evals, swarm loops, and timeline logs", async () => {
    const server = createFakeProjectoServer();
    const sdk = new ProjectoSdkClient({
      baseUrl: "http://127.0.0.1:8080",
      project: "local-swarm-sdk",
      fetchImpl: server.fetchImpl,
    });

    await sdk.getRuntimeHealth();
    await sdk.startEvalRun({ targetId: "default-flow", dataset: "smoke-assert", attemptsPerCase: 1 });
    await sdk.dispatchLoop({ prompt: "Verify durable loop", definitionOfDone: "All checks green", maxRounds: 2 });
    await sdk.getTimeline(10);

    const routes = server.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`);
    assert.deepEqual(routes, [
      "GET /api/health",
      "POST /api/eval/runs",
      "POST /api/orchestrator/loops",
      "GET /api/timeline",
    ]);
  });
});
