import crypto from "node:crypto";
import {
  computeScopeRevision,
  sha256Hex,
  type ChatMessage,
  type HarnessHook,
  type HarnessIntervention,
  type HarnessTurnContext,
  type InterventionDecision,
  type ToolCallRequest,
  type ToolCallResult,
  type ToolTrajectorySpan,
} from "@agent-durable/contracts";

export interface ModelTurnOutput {
  text: string;
  toolCalls?: ToolCallRequest[];
  tokensUsed?: number;
  estimatedCostUsd?: number;
}

export type ModelAdapter = (
  messages: ChatMessage[],
  ctx: HarnessTurnContext,
) => Promise<ModelTurnOutput> | ModelTurnOutput;

export type ToolHandler = (
  args: Record<string, unknown>,
  ctx: HarnessTurnContext,
) => Promise<unknown> | unknown;

export interface PendingApprovalRequest {
  approvalAction: string;
  prompt: string;
  scopeRevision: string;
  ttlSeconds: number;
  toolCall: ToolCallRequest;
}

export interface AgentHarnessOptions {
  model: ModelAdapter;
  tools?: Record<string, ToolHandler>;
  hooks?: HarnessHook[];
  interventions?: HarnessIntervention[];
  maxToolIterations?: number;
  maxContextMessages?: number;
  onApprovalRequired?: (req: PendingApprovalRequest, ctx: HarnessTurnContext) => Promise<boolean> | boolean;
}

export interface AgentHarnessResult {
  status: "completed" | "blocked" | "awaiting_approval";
  output: string;
  trajectory: ToolTrajectorySpan[];
  pendingApproval?: PendingApprovalRequest;
  blockedReason?: string;
}

/**
 * Strands Harness SDK-aligned modular agent loop:
 * - Hooks are strictly observe-only (spans, metrics, audit).
 * - Interventions gate, steer, or pause execution (HITL approval, budget guardrails).
 * - Sliding context window bounds prompt growth without mutating persisted history.
 */
export class AgentHarness {
  private readonly tools: Map<string, ToolHandler>;
  private readonly hooks: HarnessHook[];
  private readonly interventions: HarnessIntervention[];
  private readonly maxToolIterations: number;
  private readonly maxContextMessages: number;

  constructor(private readonly options: AgentHarnessOptions) {
    this.tools = new Map(Object.entries(options.tools ?? {}));
    this.hooks = [...(options.hooks ?? [])];
    this.interventions = [...(options.interventions ?? [])];
    this.maxToolIterations = options.maxToolIterations ?? 8;
    this.maxContextMessages = options.maxContextMessages ?? 40;
  }

  async runTurn(ctx: HarnessTurnContext, userPrompt: string): Promise<AgentHarnessResult> {
    ctx.messages.push({ role: "user", content: userPrompt });
    const trajectory: ToolTrajectorySpan[] = [];
    let finalOutput = "";

    for (let iteration = 0; iteration < this.maxToolIterations; iteration += 1) {
      const turnDecision = await this.evaluateTurnInterventions(ctx);
      if (turnDecision.action === "deny") {
        await this.fireTurnComplete(ctx, trajectory);
        return {
          status: "blocked",
          output: "",
          trajectory,
          blockedReason: turnDecision.reason,
        };
      }
      if (turnDecision.action === "steer") {
        ctx.messages.push({ role: "system", content: turnDecision.instruction });
      }

      for (const hook of this.hooks) {
        await hook.beforeModel?.(ctx);
      }

      const windowed = ctx.messages.slice(-this.maxContextMessages);
      const modelResult = await this.options.model(windowed, ctx);
      ctx.tokensUsed += modelResult.tokensUsed ?? 0;
      ctx.estimatedCostUsd += modelResult.estimatedCostUsd ?? 0;
      finalOutput = modelResult.text;

      for (const hook of this.hooks) {
        await hook.afterModel?.(ctx, modelResult.text);
      }

      const toolCalls = modelResult.toolCalls ?? [];
      if (toolCalls.length === 0) {
        ctx.messages.push({ role: "assistant", content: finalOutput });
        await this.fireTurnComplete(ctx, trajectory);
        return { status: "completed", output: finalOutput, trajectory };
      }

      for (const req of toolCalls) {
        const decision = await this.evaluateToolInterventions(ctx, req);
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
          for (const hook of this.hooks) await hook.afterTool?.(ctx, blockedSpan);
          await this.fireTurnComplete(ctx, trajectory);
          return {
            status: "blocked",
            output: "",
            trajectory,
            blockedReason: decision.reason,
          };
        }

        if (decision.action === "require_approval") {
          const pending: PendingApprovalRequest = {
            approvalAction: decision.approvalAction,
            prompt: decision.prompt,
            scopeRevision: decision.scopeRevision,
            ttlSeconds: decision.ttlSeconds ?? 3600,
            toolCall: req,
          };
          if (!this.options.onApprovalRequired) {
            await this.fireTurnComplete(ctx, trajectory);
            return {
              status: "awaiting_approval",
              output: "",
              trajectory,
              pendingApproval: pending,
            };
          }
          const approved = await this.options.onApprovalRequired(pending, ctx);
          if (!approved) {
            await this.fireTurnComplete(ctx, trajectory);
            return {
              status: "blocked",
              output: "",
              trajectory,
              blockedReason: `Approval denied for ${req.toolName}`,
            };
          }
        }

        const result = await this.executeTool(ctx, req, trajectory.length);
        const span: ToolTrajectorySpan = {
          index: trajectory.length,
          callId: req.callId,
          toolName: req.toolName,
          status: result.ok ? "ok" : "error",
          durationMs: result.durationMs,
          inputDigest: sha256Hex(req.args).slice(0, 16),
          outputDigest: sha256Hex(result.ok ? result.output : result.error).slice(0, 16),
        };
        trajectory.push(span);
        for (const hook of this.hooks) await hook.afterTool?.(ctx, span);

        ctx.messages.push({
          role: "tool",
          toolName: req.toolName,
          content: JSON.stringify(result.ok ? result.output : { error: result.error }),
        });
      }
    }

    await this.fireTurnComplete(ctx, trajectory);
    return { status: "completed", output: finalOutput, trajectory };
  }

  private async evaluateTurnInterventions(ctx: HarnessTurnContext): Promise<InterventionDecision> {
    for (const intervention of this.interventions) {
      const decision = await intervention.evaluateTurn?.(ctx);
      if (decision && decision.action !== "allow") return decision;
    }
    return { action: "allow" };
  }

  private async evaluateToolInterventions(
    ctx: HarnessTurnContext,
    req: ToolCallRequest,
  ): Promise<InterventionDecision> {
    for (const intervention of this.interventions) {
      const decision = await intervention.evaluateTool?.(ctx, req);
      if (decision && decision.action !== "allow") return decision;
    }
    return { action: "allow" };
  }

  private async executeTool(
    ctx: HarnessTurnContext,
    req: ToolCallRequest,
    _index: number,
  ): Promise<ToolCallResult> {
    for (const hook of this.hooks) {
      await hook.beforeTool?.(ctx, req);
    }
    const started = performance.now();
    const handler = this.tools.get(req.toolName);
    if (!handler) {
      return {
        callId: req.callId,
        toolName: req.toolName,
        ok: false,
        output: null,
        error: `Unknown tool: ${req.toolName}`,
        durationMs: Math.round(performance.now() - started),
      };
    }
    try {
      const output = await handler(req.args, ctx);
      return {
        callId: req.callId,
        toolName: req.toolName,
        ok: true,
        output,
        durationMs: Math.round(performance.now() - started),
      };
    } catch (err) {
      return {
        callId: req.callId,
        toolName: req.toolName,
        ok: false,
        output: null,
        error: err instanceof Error ? err.message : String(err),
        durationMs: Math.round(performance.now() - started),
      };
    }
  }

  private async fireTurnComplete(
    ctx: HarnessTurnContext,
    trajectory: ToolTrajectorySpan[],
  ): Promise<void> {
    for (const hook of this.hooks) {
      await hook.onTurnComplete?.(ctx, trajectory);
    }
  }
}

/** Observe-only hook capturing ordered tool trajectory spans (feeds TrajectoryEvaluator). */
export class TrajectoryRecorderHook implements HarnessHook {
  readonly name = "trajectory-recorder";
  readonly events: Array<{ phase: string; traceId: string; detail?: string }> = [];
  readonly recordedSpans: ToolTrajectorySpan[] = [];

  beforeModel(ctx: HarnessTurnContext): void {
    this.events.push({ phase: "beforeModel", traceId: ctx.traceId });
  }

  afterTool(ctx: HarnessTurnContext, span: ToolTrajectorySpan): void {
    this.recordedSpans.push(span);
    this.events.push({ phase: "afterTool", traceId: ctx.traceId, detail: `${span.toolName}:${span.status}` });
  }
}

/** Intervention enforcing per-session token and USD spend ceilings. */
export class BudgetGuardrailIntervention implements HarnessIntervention {
  readonly name = "budget-guardrail";

  constructor(private readonly limits: { maxTokens?: number; maxCostUsd?: number }) {}

  evaluateTurn(ctx: HarnessTurnContext): InterventionDecision {
    if (this.limits.maxTokens !== undefined && ctx.tokensUsed >= this.limits.maxTokens) {
      return { action: "deny", reason: `Token budget exceeded (${ctx.tokensUsed}/${this.limits.maxTokens})` };
    }
    if (this.limits.maxCostUsd !== undefined && ctx.estimatedCostUsd >= this.limits.maxCostUsd) {
      return { action: "deny", reason: `USD budget exceeded ($${ctx.estimatedCostUsd.toFixed(4)}/$${this.limits.maxCostUsd})` };
    }
    return { action: "allow" };
  }
}

/** Intervention requiring explicit human approval for guarded tool prefixes. */
export class GuardedToolApprovalIntervention implements HarnessIntervention {
  readonly name = "guarded-tool-approval";

  constructor(private readonly guardedPrefixes: string[]) {}

  evaluateTool(_ctx: HarnessTurnContext, req: ToolCallRequest): InterventionDecision {
    const guarded = this.guardedPrefixes.some((prefix) => req.toolName.startsWith(prefix));
    if (!guarded) return { action: "allow" };
    return {
      action: "require_approval",
      approvalAction: req.toolName,
      prompt: `Approve execution of guarded tool ${req.toolName}?`,
      scopeRevision: computeScopeRevision(req.toolName, req.args),
      ttlSeconds: 86_400,
    };
  }
}

export {
  createAnthropicModelAdapter,
  createGeminiModelAdapter,
  createOpenAICompatModelAdapter,
  formatW3cTraceparent,
  type ProviderFetch,
  type ToolSpec,
} from "./providers.js";

export function createTurnContext(partial: Partial<HarnessTurnContext> = {}): HarnessTurnContext {
  return {
    traceId: partial.traceId ?? `trace-${crypto.randomUUID()}`,
    sessionId: partial.sessionId ?? crypto.randomUUID(),
    tenantId: partial.tenantId ?? "default",
    turn: partial.turn ?? 1,
    messages: partial.messages ?? [],
    tokensUsed: partial.tokensUsed ?? 0,
    estimatedCostUsd: partial.estimatedCostUsd ?? 0,
    metadata: partial.metadata ?? {},
  };
}
