import {
  sha256Hex,
  type ApprovalDecisionPayload,
  type CheckpointRecord,
  type CheckpointStore,
  type DurableStepRunner,
  type HarnessHook,
  type HarnessIntervention,
  type HarnessTurnContext,
  type ToolTrajectorySpan,
} from "@agent-durable/contracts";
import type {
  ModelAdapter,
  ToolHandler,
} from "@agent-durable/variant-01-strands-harness";

export interface StrandsDurableTurnEvent {
  traceId: string;
  sessionId: string;
  tenantId: string;
  turn: number;
  prompt: string;
  maxIterations?: number;
}

export interface StrandsDurableTurnResult {
  status: "completed" | "blocked" | "rejected";
  output: string;
  trajectory: ToolTrajectorySpan[];
  revisionsHandled: number;
  checkpointId?: string;
  reason?: string;
}

export interface StrandsDurableAgentDeps {
  model: ModelAdapter;
  tools: Record<string, ToolHandler>;
  hooks?: HarnessHook[];
  interventions?: HarnessIntervention[];
  checkpointStore?: CheckpointStore;
  notifyApprover: (packet: {
    callbackId: string;
    sessionId: string;
    action: string;
    prompt: string;
    scopeRevision: string;
  }) => Promise<void>;
}

/**
 * Zero-idle durable polling helper (AWS Compute Blog pattern for external APIs without webhooks).
 * Alternates checkpointed `context.step()` polls with `context.wait()` suspensions.
 */
export async function pollWithDurableWait<T>(
  durable: DurableStepRunner,
  name: string,
  checkFn: (attempt: number) => Promise<{ done: boolean; value?: T }>,
  options: { maxAttempts: number; intervalMs: number },
): Promise<{ status: "completed"; attempts: number; value: T } | { status: "timeout"; attempts: number }> {
  for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
    const res = await durable.step(`${name}-poll-${attempt}`, () => checkFn(attempt));
    if (res.done) {
      return { status: "completed", attempts: attempt, value: res.value as T };
    }
    if (attempt < options.maxAttempts) {
      await durable.wait(`${name}-wait-${attempt}`, options.intervalMs);
    }
  }
  return { status: "timeout", attempts: options.maxAttempts };
}

export interface SpecialistStage<TState> {
  name: string;
  run: (state: TState) => Promise<TState> | TState;
}

/**
 * Fault-tolerant multi-agent specialist pipeline inside one durable execution.
 * Each specialist agent stage (e.g. parser -> policy-checker -> synthesizer) runs inside
 * its own checkpointed `context.step()`, so downstream failures replay completed stages at $0.
 */
export async function runSpecialistPipeline<TState>(
  durable: DurableStepRunner,
  initialState: TState,
  stages: Array<SpecialistStage<TState>>,
): Promise<TState> {
  let state = initialState;
  for (const stage of stages) {
    state = await durable.step(`specialist-${stage.name}`, () => stage.run(state));
  }
  return state;
}

/**
 * Combined Strands + AWS Lambda Durable Functions self-healing agent loop:
 * - Every model turn runs inside context.step("model-iter-N") so replays never re-bill.
 * - Every tool call runs inside context.step("tool-iter-N-callId") so side effects execute once.
 * - Any Intervention returning `require_approval` suspends cleanly in context.waitForCallback().
 * - If the reviewer responds with `decision: "revised"`, feedback is injected into the next
 *   iteration so the agent self-heals without re-running earlier completed steps.
 */
export function createStrandsDurableWorkflow(deps: StrandsDurableAgentDeps) {
  const hooks = deps.hooks ?? [];
  const interventions = deps.interventions ?? [];

  return async (
    event: StrandsDurableTurnEvent,
    durable: DurableStepRunner,
  ): Promise<StrandsDurableTurnResult> => {
    const prior = deps.checkpointStore
      ? await durable.step("load-session-snapshot", () =>
          deps.checkpointStore!.get(event.tenantId, event.sessionId),
        )
      : null;

    const priorMessages = Array.isArray(prior?.payload.messages)
      ? (prior!.payload.messages as HarnessTurnContext["messages"])
      : [];

    const ctx: HarnessTurnContext = {
      traceId: event.traceId,
      sessionId: event.sessionId,
      tenantId: event.tenantId,
      turn: event.turn,
      messages: [...priorMessages, { role: "user", content: event.prompt }],
      tokensUsed: Number(prior?.payload.tokensUsed ?? 0),
      estimatedCostUsd: Number(prior?.payload.estimatedCostUsd ?? 0),
      metadata: {},
    };

    const trajectory: ToolTrajectorySpan[] = [];
    const maxIterations = event.maxIterations ?? 8;
    let finalOutput = "";
    let revisionsHandled = 0;

    for (let iter = 1; iter <= maxIterations; iter += 1) {
      for (const intervention of interventions) {
        const decision = await intervention.evaluateTurn?.(ctx);
        if (decision?.action === "deny") {
          return {
            status: "blocked",
            output: "",
            trajectory,
            revisionsHandled,
            reason: decision.reason,
          };
        }
        if (decision?.action === "steer") {
          ctx.messages.push({ role: "system", content: decision.instruction });
        }
      }

      const modelOut = await durable.step(`model-iter-${iter}`, async () => {
        for (const hook of hooks) await hook.beforeModel?.(ctx);
        const out = await deps.model([...ctx.messages], ctx);
        const hookCtx: HarnessTurnContext = {
          ...ctx,
          tokensUsed: ctx.tokensUsed + (out.tokensUsed ?? 0),
          estimatedCostUsd: ctx.estimatedCostUsd + (out.estimatedCostUsd ?? 0),
        };
        for (const hook of hooks) await hook.afterModel?.(hookCtx, out.text);
        return out;
      });
      ctx.tokensUsed += modelOut.tokensUsed ?? 0;
      ctx.estimatedCostUsd += modelOut.estimatedCostUsd ?? 0;
      finalOutput = modelOut.text;

      const toolCalls = modelOut.toolCalls ?? [];
      if (toolCalls.length === 0) {
        ctx.messages.push({ role: "assistant", content: finalOutput });
        break;
      }

      let replanRequested = false;

      for (const req of toolCalls) {
        for (const intervention of interventions) {
          const decision = await intervention.evaluateTool?.(ctx, req);
          if (!decision || decision.action === "allow") continue;

          if (decision.action === "deny") {
            const blockedSpan: ToolTrajectorySpan = {
              index: trajectory.length,
              callId: req.callId,
              toolName: req.toolName,
              status: "blocked",
              durationMs: 0,
              inputDigest: sha256Hex(req.args).slice(0, 16),
              outputDigest: sha256Hex(decision.reason).slice(0, 16),
            };
            trajectory.push(blockedSpan);
            for (const hook of hooks) await hook.afterTool?.(ctx, blockedSpan);
            return {
              status: "blocked",
              output: "",
              trajectory,
              revisionsHandled,
              reason: decision.reason,
            };
          }

          if (decision.action === "require_approval") {
            const approval = await durable.waitForCallback<ApprovalDecisionPayload>(
              `approval-iter-${iter}-${req.callId}`,
              async (callbackId) => {
                await deps.notifyApprover({
                  callbackId,
                  sessionId: event.sessionId,
                  action: decision.approvalAction,
                  prompt: decision.prompt,
                  scopeRevision: decision.scopeRevision,
                });
              },
              { timeoutSeconds: decision.ttlSeconds ?? 86_400 },
            );

            // Self-healing branch: reviewer requested revisions instead of hard rejection
            if (approval.decision === "revised") {
              revisionsHandled += 1;
              ctx.messages.push({
                role: "system",
                content: `Reviewer (${approval.decidedBy}) requested revisions for ${req.toolName}: ${approval.note ?? "Adjust plan and retry."}`,
              });
              replanRequested = true;
              break;
            }

            if (!approval.approved || approval.scopeRevision !== decision.scopeRevision) {
              return {
                status: "rejected",
                output: "",
                trajectory,
                revisionsHandled,
                reason: approval.approved
                  ? "Approval scopeRevision mismatch"
                  : (approval.note ?? "Operator rejected guarded tool"),
              };
            }
          }
        }

        if (replanRequested) break;

        const spanIndex = trajectory.length;
        const { toolOutcome, span } = await durable.step(`tool-iter-${iter}-${req.callId}`, async () => {
          for (const hook of hooks) await hook.beforeTool?.(ctx, req);
          const handler = deps.tools[req.toolName];
          let outcome: { ok: boolean; output: unknown; error: string | undefined };
          if (!handler) {
            outcome = { ok: false, output: null, error: `Unknown tool: ${req.toolName}` };
          } else {
            try {
              const output = await handler(req.args, ctx);
              outcome = { ok: true, output, error: undefined };
            } catch (err) {
              outcome = {
                ok: false,
                output: null,
                error: err instanceof Error ? err.message : String(err),
              };
            }
          }

          const toolSpan: ToolTrajectorySpan = {
            index: spanIndex,
            callId: req.callId,
            toolName: req.toolName,
            status: outcome.ok ? "ok" : "error",
            durationMs: 0,
            inputDigest: sha256Hex(req.args).slice(0, 16),
            outputDigest: sha256Hex(outcome.ok ? outcome.output : outcome.error).slice(0, 16),
          };
          for (const hook of hooks) await hook.afterTool?.(ctx, toolSpan);
          return { toolOutcome: outcome, span: toolSpan };
        });

        trajectory.push(span);

        ctx.messages.push({
          role: "tool",
          toolName: req.toolName,
          content: JSON.stringify(toolOutcome.ok ? toolOutcome.output : { error: toolOutcome.error }),
        });
      }
    }

    await durable.step("hook-turn-complete", async () => {
      for (const hook of hooks) await hook.onTurnComplete?.(ctx, trajectory);
    });

    let checkpointId: string | undefined;
    if (deps.checkpointStore) {
      checkpointId = `turn-${event.turn}`;
      const record: CheckpointRecord = {
        tenantId: event.tenantId,
        sessionId: event.sessionId,
        checkpointId,
        parentCheckpointId: prior?.record.checkpointId,
        createdAt: new Date().toISOString(),
      };
      await durable.step("save-session-snapshot", () =>
        deps.checkpointStore!.put(record, {
          messages: ctx.messages,
          tokensUsed: ctx.tokensUsed,
          estimatedCostUsd: ctx.estimatedCostUsd,
          trajectory,
        }),
      );
    }

    return {
      status: "completed",
      output: finalOutput,
      trajectory,
      revisionsHandled,
      checkpointId,
    };
  };
}

export * from "./factory-run.js";
