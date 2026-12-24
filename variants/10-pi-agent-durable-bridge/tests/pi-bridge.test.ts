import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_INLINE_CHECKPOINT_BYTES,
  type HarnessHook,
  type HarnessIntervention,
  type HarnessTurnContext,
  type ToolTrajectorySpan,
} from "@agent-durable/contracts";
import { AgentHarness } from "@agent-durable/variant-01-strands-harness";
import { createStrandsDurableWorkflow } from "@agent-durable/variant-07-strands-lambda-durable";
import {
  InMemoryPiDurableStorage,
  PiDurableCheckpointStore,
  PiDurableReplayRunner,
  createCodemodeToolHandler,
  createPiAgentEventBridge,
  translatePiMessagesToChatMessages,
  wrapHarnessAsPiAgent,
  type PiAgentEvent,
  type PiAgentMessage,
  type PiCodemodeSandboxLike,
  type PiCodemodeTool,
} from "../src/index.js";

function makeCtx(overrides: Partial<HarnessTurnContext> = {}): HarnessTurnContext {
  return {
    traceId: "trace-pi-001",
    sessionId: "sess-pi-001",
    tenantId: "tenant-work",
    turn: 1,
    messages: [],
    tokensUsed: 0,
    estimatedCostUsd: 0,
    metadata: {},
    ...overrides,
  };
}

describe("Variant 10: Pi <-> @agent-durable/contracts <-> AWS Bridge", () => {
  it("translates Pi messages, bridges events to spans/hooks, and wraps AgentHarness as PiAgentLike", async () => {
    const rawMessages: PiAgentMessage[] = [
      { role: "system", content: "You are a concise assistant." },
      { role: "ui_card", content: "ephemeral loading spinner", custom: { kind: "spinner" } },
      { role: "user", content: [{ type: "text", text: "Check deploy status" }] },
      { role: "toolResult", toolName: "status", content: "healthy" },
      { role: "assistant", content: "Service is healthy." },
    ];

    const translated = translatePiMessagesToChatMessages(rawMessages, {
      transformContext: (msgs) => [...msgs, { role: "ui_banner", content: "ignore me" }],
    });
    assert.deepEqual(translated, [
      { role: "system", content: "You are a concise assistant." },
      { role: "user", content: "Check deploy status" },
      { role: "tool", toolName: "status", content: "healthy" },
      { role: "assistant", content: "Service is healthy." },
    ]);

    const hookEvents: string[] = [];
    const seenTrajectories: ToolTrajectorySpan[][] = [];
    const hook: HarnessHook = {
      name: "recorder",
      beforeModel: () => {
        hookEvents.push("beforeModel");
      },
      afterModel: () => {
        hookEvents.push("afterModel");
      },
      beforeTool: (_ctx, req) => {
        hookEvents.push(`beforeTool:${req.toolName}`);
      },
      afterTool: (_ctx, span) => {
        hookEvents.push(`afterTool:${span.toolName}:${span.status}`);
      },
      onTurnComplete: (_ctx, trajectory) => {
        hookEvents.push("onTurnComplete");
        seenTrajectories.push(trajectory);
      },
    };

    let clock = 1000;
    const bridge = createPiAgentEventBridge(makeCtx(), [hook], {
      nowMs: () => {
        clock += 25;
        return clock;
      },
    });

    const harness = new AgentHarness({
      tools: {
        lookup_status: () => ({ ok: true, region: "us-east-1" }),
      },
      model: async (_msgs, ctx) => {
        if (ctx.metadata.called) {
          return { text: "us-east-1 is green", tokensUsed: 15 };
        }
        ctx.metadata.called = true;
        return {
          text: "",
          toolCalls: [{ callId: "c1", toolName: "lookup_status", args: { service: "api" } }],
          tokensUsed: 10,
        };
      },
    });

    const piAgent = wrapHarnessAsPiAgent(harness, makeCtx(), { systemPrompt: "Ops helper" });
    const capturedTypes: PiAgentEvent["type"][] = [];
    const pendingBridgeWork: Promise<void>[] = [];
    piAgent.subscribe((event) => {
      capturedTypes.push(event.type);
      pendingBridgeWork.push(bridge.listener(event));
    });

    await piAgent.prompt("How is api?");
    await Promise.all(pendingBridgeWork);

    assert.equal(piAgent.state.messages.length, 2);
    assert.equal(piAgent.state.messages[1]?.content, "us-east-1 is green");
    assert.ok(capturedTypes.includes("tool_execution_start"));
    assert.ok(capturedTypes.includes("tool_execution_end"));
    assert.deepEqual(hookEvents, [
      "beforeTool:lookup_status",
      "afterTool:lookup_status:ok",
      "beforeModel",
      "afterModel",
      "onTurnComplete",
    ]);

    const trajectory = bridge.getTrajectory();
    assert.equal(trajectory.length, 1);
    assert.equal(trajectory[0]?.toolName, "lookup_status");
    assert.equal(trajectory[0]?.status, "ok");
    assert.equal(seenTrajectories[0]?.length, 1);

    const spans = bridge.getSpans();
    assert.equal(spans.length, 2);
    assert.equal(spans[0]?.name, "pi.tool.lookup_status");
    assert.equal(spans[1]?.name, "pi.model.turn");
  });

  it("replays committed steps without re-execution and integrates with Strands durable workflow", async () => {
    const storage = new InMemoryPiDurableStorage();
    const runner = new PiDurableReplayRunner(storage);
    const checkpoints = new PiDurableCheckpointStore(storage);

    let modelCalls = 0;
    let toolCalls = 0;
    let approvalCallbackId = "";

    const approvalGate: HarnessIntervention = {
      name: "deploy-approval",
      evaluateTool: (_ctx, req) =>
        req.toolName === "deploy"
          ? {
              action: "require_approval",
              approvalAction: "deploy_prod",
              prompt: "Approve production deploy?",
              scopeRevision: "rev-pi-1",
            }
          : { action: "allow" },
    };

    const workflow = createStrandsDurableWorkflow({
      model: async () => {
        modelCalls += 1;
        if (modelCalls === 1) {
          return {
            text: "",
            toolCalls: [{ callId: "dep-1", toolName: "deploy", args: { env: "prod" } }],
            tokensUsed: 20,
          };
        }
        return { text: "Deployed to prod.", tokensUsed: 12 };
      },
      tools: {
        deploy: () => {
          toolCalls += 1;
          return { deployed: true };
        },
      },
      interventions: [approvalGate],
      checkpointStore: checkpoints,
      notifyApprover: async (packet) => {
        approvalCallbackId = packet.callbackId;
      },
    });

    const event = {
      traceId: "trace-dur-1",
      sessionId: "sess-dur-1",
      tenantId: "tenant-work",
      turn: 1,
      prompt: "Ship release",
    };

    // First invocation suspends at HITL callback after committing model-iter-1
    const first = await runner.invoke("sess-dur-1", workflow, event);
    assert.equal(first.status, "suspended");
    assert.equal(first.kind, "callback");
    assert.ok(approvalCallbackId.startsWith("pi-cb-"));
    assert.equal(modelCalls, 1);
    assert.equal(toolCalls, 0);

    // Simulate crash/restart with a fresh replay runner reading the same durable storage
    const restartedRunner = new PiDurableReplayRunner(storage);
    await restartedRunner.deliverCallback("sess-dur-1", approvalCallbackId, {
      approved: true,
      decision: "approved",
      decidedBy: "reviewer-1",
      scopeRevision: "rev-pi-1",
    });

    const second = await restartedRunner.invoke("sess-dur-1", workflow, event);
    assert.equal(second.status, "completed");
    assert.equal(second.result.status, "completed");
    assert.equal(second.result.output, "Deployed to prod.");
    // model-iter-1 replayed from commit log (only model-iter-2 ran on resume)
    assert.equal(modelCalls, 2);
    assert.equal(toolCalls, 1);

    // Verify CheckpointStore offload metadata triggers above 350 KB
    const largePayload = { blob: "x".repeat(DEFAULT_INLINE_CHECKPOINT_BYTES + 128) };
    const offloaded = await checkpoints.put(
      {
        tenantId: "tenant-work",
        sessionId: "sess-dur-1",
        checkpointId: "cp-large",
        createdAt: new Date().toISOString(),
      },
      largePayload,
    );
    assert.equal(offloaded.inlinePayload, undefined);
    assert.ok(offloaded.blobOffload?.uri.startsWith("pi-durable://blobs/"));
    assert.ok((offloaded.blobOffload?.uncompressedBytes ?? 0) > DEFAULT_INLINE_CHECKPOINT_BYTES);
  });

  it("wraps pi-codemode sandboxes with fail-closed interventions and compact context summaries", async () => {
    const spans: ToolTrajectorySpan[] = [];
    const hook: HarnessHook = {
      name: "codemode-audit",
      afterTool: (_ctx, span) => {
        spans.push(span);
      },
    };
    const gate: HarnessIntervention = {
      name: "block-destructive",
      evaluateTool: (_ctx, req) => {
        if (req.toolName === "delete_bucket") {
          return { action: "deny", reason: "destructive ops denied inside codemode" };
        }
        if (req.toolName === "rotate_key") {
          return {
            action: "require_approval",
            approvalAction: "rotate_key",
            prompt: "Confirm key rotation",
            scopeRevision: "rev-cm-1",
          };
        }
        return { action: "allow" };
      },
    };

    const bigIntermediatePayload = "row,".repeat(5000);
    let deleteExecuted = false;
    let rotateExecuted = false;

    const tools: PiCodemodeTool[] = [
      {
        name: "fetch_rows",
        description: "Returns large dataset",
        execute: async () => ({ raw: bigIntermediatePayload, count: 5000 }),
      },
      {
        name: "delete_bucket",
        description: "Deletes storage bucket",
        execute: async () => {
          deleteExecuted = true;
          return { deleted: true };
        },
      },
      {
        name: "rotate_key",
        description: "Rotates API key",
        execute: async () => {
          rotateExecuted = true;
          return { rotated: true };
        },
      },
    ];

    const fakeSandboxFactory = (wrappedTools: PiCodemodeTool[]): PiCodemodeSandboxLike => ({
      execute: async () => {
        const byName = new Map(wrappedTools.map((t) => [t.name, t]));
        const data = (await byName.get("fetch_rows")!.execute({}, {})) as { count: number };
        const errors: string[] = [];
        for (const blockedName of ["delete_bucket", "rotate_key"]) {
          try {
            await byName.get(blockedName)!.execute({ target: "prod" }, {});
          } catch (err) {
            errors.push(err instanceof Error ? err.message : String(err));
          }
        }
        return {
          ok: true,
          value: { rowCount: data.count },
          output: [{ type: "text", text: `processed ${data.count} rows (${errors.length} blocked)` }],
          calls: [
            { tool: "fetch_rows", durationMs: 2, ok: true },
            { tool: "delete_bucket", durationMs: 1, ok: false, error: errors[0] },
            { tool: "rotate_key", durationMs: 1, ok: false, error: errors[1] },
          ],
          store: { lastCount: data.count },
        };
      },
    });

    const { toolHandler, codemodeToolSpec, getTrajectory } = createCodemodeToolHandler({
      tools,
      hooks: [hook],
      interventions: [gate],
      createSandbox: fakeSandboxFactory,
    });

    assert.equal(codemodeToolSpec.name, "execute_code");
    const summary = (await toolHandler(
      { code: "const d = await tools.fetch_rows({}); return { rowCount: d.count };" },
      makeCtx(),
    )) as Record<string, unknown>;

    assert.equal(deleteExecuted, false);
    assert.equal(rotateExecuted, false);
    assert.equal(summary.ok, true);
    assert.deepEqual(summary.value, { rowCount: 5000 });
    assert.equal(summary.callCount, 3);
    assert.equal((summary.blockedCalls as unknown[]).length, 2);
    // Raw 20KB intermediate payload must not leak into summary returned to LLM context
    assert.equal(JSON.stringify(summary).includes("row,row,row"), false);

    assert.deepEqual(
      spans.map((s) => `${s.toolName}:${s.status}`),
      ["fetch_rows:ok", "delete_bucket:blocked", "rotate_key:blocked"],
    );
    assert.equal(getTrajectory().length, 3);
  });
});
