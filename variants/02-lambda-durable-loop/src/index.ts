import crypto from "node:crypto";
import {
  computeScopeRevision,
  type ApprovalDecisionPayload,
  type CallbackWaitOptions,
  type DurableStepRunner,
} from "@agent-durable/contracts";

/**
 * Thrown internally by LocalDurableReplayRunner to simulate AWS Lambda Durable Functions
 * cleanly terminating an invocation while waiting for an external callback or timer.
 */
export class ExecutionSuspendedError extends Error {
  constructor(
    readonly kind: "callback" | "wait",
    readonly operationName: string,
    readonly callbackId?: string,
  ) {
    super(`Durable execution suspended at ${kind}:${operationName}`);
    this.name = "ExecutionSuspendedError";
  }
}

export interface DurableExecutionHistory {
  steps: Map<string, unknown>;
  callbacks: Map<string, { callbackId: string; resolved: boolean; result?: unknown; error?: string }>;
  completedWaits: Set<string>;
}

/**
 * Local deterministic checkpoint/replay runner mirroring AWS Lambda Durable Functions:
 * - Completed context.step() calls return checkpointed outputs without re-running fn().
 * - context.waitForCallback() executes submitter once, suspends, and resumes once
 *   deliverCallbackSuccess(callbackId, payload) is called.
 */
export class LocalDurableReplayRunner {
  readonly history: DurableExecutionHistory = {
    steps: new Map(),
    callbacks: new Map(),
    completedWaits: new Set(),
  };

  deliverCallbackSuccess(callbackId: string, payload: unknown): void {
    for (const entry of this.history.callbacks.values()) {
      if (entry.callbackId === callbackId) {
        entry.resolved = true;
        entry.result = payload;
        return;
      }
    }
    throw new Error(`Unknown callbackId: ${callbackId}`);
  }

  deliverCallbackFailure(callbackId: string, errorMessage: string): void {
    for (const entry of this.history.callbacks.values()) {
      if (entry.callbackId === callbackId) {
        entry.resolved = true;
        entry.error = errorMessage;
        return;
      }
    }
    throw new Error(`Unknown callbackId: ${callbackId}`);
  }

  async invoke<TEvent, TResult>(
    handler: (event: TEvent, ctx: DurableStepRunner) => Promise<TResult>,
    event: TEvent,
  ): Promise<
    | { status: "completed"; result: TResult }
    | { status: "suspended"; kind: "callback" | "wait"; operationName: string; callbackId?: string }
  > {
    const runner: DurableStepRunner = {
      step: async <T>(name: string, fn: () => Promise<T> | T): Promise<T> => {
        if (this.history.steps.has(name)) {
          return this.history.steps.get(name) as T;
        }
        const value = await fn();
        this.history.steps.set(name, value);
        return value;
      },
      wait: async (name: string, _durationMs: number): Promise<void> => {
        if (this.history.completedWaits.has(name)) return;
        this.history.completedWaits.add(name);
        throw new ExecutionSuspendedError("wait", name);
      },
      waitForCallback: async <T>(
        name: string,
        submitter: (callbackId: string) => Promise<void> | void,
        _options?: CallbackWaitOptions,
      ): Promise<T> => {
        const existing = this.history.callbacks.get(name);
        if (existing?.resolved) {
          if (existing.error) throw new Error(existing.error);
          return existing.result as T;
        }
        if (!existing) {
          const callbackId = `cb-${crypto.randomUUID()}`;
          this.history.callbacks.set(name, { callbackId, resolved: false });
          await submitter(callbackId);
          throw new ExecutionSuspendedError("callback", name, callbackId);
        }
        throw new ExecutionSuspendedError("callback", name, existing.callbackId);
      },
    };

    try {
      const result = await handler(event, runner);
      return { status: "completed", result };
    } catch (err) {
      if (err instanceof ExecutionSuspendedError) {
        return {
          status: "suspended",
          kind: err.kind,
          operationName: err.operationName,
          callbackId: err.callbackId,
        };
      }
      throw err;
    }
  }
}

// ─── Durable Agent Workflow Using Portable DurableStepRunner ─────────────────

export interface DurableAgentTaskEvent {
  taskId: string;
  tenantId: string;
  prompt: string;
  requireApprovalForAction?: string;
}

export interface DurableAgentDependencies {
  planAction: (prompt: string) => Promise<{ action: string; params: Record<string, unknown> }>;
  notifyApprover: (packet: {
    callbackId: string;
    taskId: string;
    action: string;
    scopeRevision: string;
  }) => Promise<void>;
  executeAction: (action: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  synthesize: (prompt: string, actionResult: Record<string, unknown>) => Promise<string>;
}

export interface DurableAgentTaskResult {
  taskId: string;
  status: "completed" | "rejected";
  scopeRevision: string;
  approvedBy?: string;
  output?: string;
  reason?: string;
}

/**
 * Code-first durable agent workflow:
 * 1. Checkpoints model planning step (never re-billed on replay).
 * 2. Suspends with zero idle compute cost waiting on HITL approval callback.
 * 3. Validates scopeRevision before executing the side-effecting tool step.
 * 4. Checkpoints final synthesis step.
 */
export function createDurableAgentWorkflow(deps: DurableAgentDependencies) {
  return async (
    event: DurableAgentTaskEvent,
    context: DurableStepRunner,
  ): Promise<DurableAgentTaskResult> => {
    const plan = await context.step("plan-action", () => deps.planAction(event.prompt));
    const scopeRevision = computeScopeRevision(plan.action, plan.params);

    let approvedBy: string | undefined;
    if (event.requireApprovalForAction && plan.action.startsWith(event.requireApprovalForAction)) {
      const decision = await context.waitForCallback<ApprovalDecisionPayload>(
        "hitl-approval",
        async (callbackId) => {
          await deps.notifyApprover({
            callbackId,
            taskId: event.taskId,
            action: plan.action,
            scopeRevision,
          });
        },
        { timeoutSeconds: 86_400 },
      );

      if (!decision.approved) {
        return {
          taskId: event.taskId,
          status: "rejected",
          scopeRevision,
          approvedBy: decision.decidedBy,
          reason: decision.note ?? "Operator rejected action",
        };
      }
      if (decision.scopeRevision !== scopeRevision) {
        return {
          taskId: event.taskId,
          status: "rejected",
          scopeRevision,
          approvedBy: decision.decidedBy,
          reason: "Approval scopeRevision mismatch",
        };
      }
      approvedBy = decision.decidedBy;
    }

    const actionResult = await context.step("execute-action", () =>
      deps.executeAction(plan.action, plan.params),
    );
    const output = await context.step("synthesize-answer", () =>
      deps.synthesize(event.prompt, actionResult),
    );

    return {
      taskId: event.taskId,
      status: "completed",
      scopeRevision,
      approvedBy,
      output,
    };
  };
}

/**
 * Adapter bridging @aws/durable-execution-sdk-js DurableContext to DurableStepRunner.
 * Wrap in AWS Lambda with:
 *   import { withDurableExecution, DurableContext } from "@aws/durable-execution-sdk-js";
 *   export const handler = withDurableExecution((event, ctx) => workflow(event, adaptAwsDurableContext(ctx)));
 */
export interface AwsDurableContextLike {
  step<T>(name: string, fn: () => Promise<T> | T): Promise<T>;
  wait(options: { seconds: number }): Promise<void>;
  waitForCallback<T>(
    submitter: (callbackId: string) => Promise<void>,
    options?: { timeout?: { seconds: number } },
  ): Promise<T>;
}

export function adaptAwsDurableContext(ctx: AwsDurableContextLike): DurableStepRunner {
  return {
    step: (name, fn) => ctx.step(name, fn),
    wait: (_name, durationMs) => ctx.wait({ seconds: Math.max(1, Math.ceil(durationMs / 1000)) }),
    waitForCallback: (name, submitter, options) =>
      ctx.waitForCallback(
        async (callbackId) => {
          await submitter(callbackId);
        },
        options?.timeoutSeconds ? { timeout: { seconds: options.timeoutSeconds } } : undefined,
      ),
  };
}
