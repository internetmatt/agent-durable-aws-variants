import crypto from "node:crypto";

// ─── 1. Harness: Hooks (observe) vs Interventions (gate/steer) ───────────────

export type MessageRole = "system" | "user" | "assistant" | "tool";

export interface ChatMessage {
  role: MessageRole;
  content: string;
  toolName?: string;
}

export interface ToolCallRequest {
  callId: string;
  toolName: string;
  args: Record<string, unknown>;
}

export interface ToolCallResult {
  callId: string;
  toolName: string;
  ok: boolean;
  output: unknown;
  error?: string;
  durationMs: number;
}

export interface ToolTrajectorySpan {
  index: number;
  callId: string;
  toolName: string;
  status: "ok" | "error" | "blocked";
  durationMs: number;
  inputDigest: string;
  outputDigest: string;
}

export interface HarnessTurnContext {
  traceId: string;
  sessionId: string;
  tenantId: string;
  turn: number;
  messages: ChatMessage[];
  tokensUsed: number;
  estimatedCostUsd: number;
  metadata: Record<string, unknown>;
}

export interface HarnessHook {
  readonly name: string;
  beforeModel?(ctx: HarnessTurnContext): Promise<void> | void;
  afterModel?(ctx: HarnessTurnContext, responseText: string): Promise<void> | void;
  beforeTool?(ctx: HarnessTurnContext, req: ToolCallRequest): Promise<void> | void;
  afterTool?(ctx: HarnessTurnContext, span: ToolTrajectorySpan): Promise<void> | void;
  onTurnComplete?(ctx: HarnessTurnContext, trajectory: ToolTrajectorySpan[]): Promise<void> | void;
}

export type InterventionDecision =
  | { action: "allow" }
  | { action: "deny"; reason: string }
  | { action: "steer"; instruction: string }
  | {
      action: "require_approval";
      approvalAction: string;
      prompt: string;
      scopeRevision: string;
      ttlSeconds?: number;
    };

export interface HarnessIntervention {
  readonly name: string;
  evaluateTool?(
    ctx: HarnessTurnContext,
    req: ToolCallRequest,
  ): Promise<InterventionDecision> | InterventionDecision;
  evaluateTurn?(
    ctx: HarnessTurnContext,
  ): Promise<InterventionDecision> | InterventionDecision;
}

// ─── 2. Durable Execution (Step / Wait / Callback) ───────────────────────────

export interface CallbackWaitOptions {
  timeoutSeconds?: number;
}

export interface ApprovalDecisionPayload {
  approved: boolean;
  /** Optional explicit outcome mirroring Projecto's ApprovalStatus ("revised" triggers self-healing). */
  decision?: "approved" | "rejected" | "revised";
  decidedBy: string;
  scopeRevision: string;
  note?: string;
}

export interface OtelCompatibleSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: "internal" | "client";
  startTimeUnixMs: number;
  endTimeUnixMs: number;
  status: "ok" | "error";
  attributes: Record<string, string | number | boolean>;
}

export interface DurableStepRunner {
  step<T>(name: string, fn: () => Promise<T> | T): Promise<T>;
  wait(name: string, durationMs: number): Promise<void>;
  waitForCallback<T>(
    name: string,
    submitter: (callbackId: string) => Promise<void> | void,
    options?: CallbackWaitOptions,
  ): Promise<T>;
}

// ─── 3. Checkpoint & Blob-Offload Storage ────────────────────────────────────

export const DEFAULT_INLINE_CHECKPOINT_BYTES = 350 * 1024;

export interface CheckpointRecord {
  tenantId: string;
  sessionId: string;
  checkpointId: string;
  parentCheckpointId?: string;
  createdAt: string;
  ttlEpochSeconds?: number;
  inlinePayload?: Record<string, unknown>;
  blobOffload?: {
    uri: string;
    encoding: "gzip+json";
    sha256: string;
    uncompressedBytes: number;
  };
}

export interface CheckpointStore {
  put(record: CheckpointRecord, payload: Record<string, unknown>): Promise<CheckpointRecord>;
  get(
    tenantId: string,
    sessionId: string,
    checkpointId?: string,
  ): Promise<{ record: CheckpointRecord; payload: Record<string, unknown> } | null>;
  listHistory(tenantId: string, sessionId: string, limit?: number): Promise<CheckpointRecord[]>;
}

// ─── 4. Evals & Outcome Ledger (builder !== verifier) ────────────────────────

export type TrajectoryMatchMode = "exact" | "in_order" | "any_order";

export interface EvalCase {
  id: string;
  prompt: string;
  expectedContains?: string[];
  expectedTrajectory?: {
    mode: TrajectoryMatchMode;
    tools: string[];
  };
  maxTokens?: number;
  maxCostUsd?: number;
}

export type OutcomeTaskClass = "code" | "review" | "research" | "ops" | "voice" | "ui";

export interface OutcomeReceipt {
  receiptId: string;
  taskId: string;
  taskClass: OutcomeTaskClass;
  harness: string;
  model: string;
  builder: string;
  verifier: string;
  passedFirstTry: boolean;
  accepted: boolean;
  reviewFindings: number;
  tokens: number;
  costUsd: number;
  latencyMs: number;
  trajectory: ToolTrajectorySpan[];
  recordedAt: string;
}

// ─── 5. Shared Deterministic Utilities ───────────────────────────────────────

export function sha256Hex(input: unknown): string {
  const serialized = typeof input === "string" ? input : JSON.stringify(input ?? null);
  return crypto.createHash("sha256").update(serialized).digest("hex");
}

export function computeScopeRevision(action: string, packet: Record<string, unknown>): string {
  const canonicalKeys = Object.keys(packet).sort();
  const canonical: Record<string, unknown> = {};
  for (const key of canonicalKeys) {
    canonical[key] = packet[key];
  }
  return sha256Hex({ action, packet: canonical }).slice(0, 24);
}

export function assertIndependentVerifier(receipt: Pick<OutcomeReceipt, "builder" | "verifier">): void {
  const builder = receipt.builder.trim().toLowerCase();
  const verifier = receipt.verifier.trim().toLowerCase();
  if (!builder || !verifier) {
    throw new Error("OutcomeReceipt requires non-empty builder and verifier identities");
  }
  if (builder === verifier) {
    throw new Error(`OutcomeReceipt violates builder !== verifier waterline (${receipt.builder})`);
  }
}

export function scoreTrajectory(
  actualTools: string[],
  expectedTools: string[],
  mode: TrajectoryMatchMode,
): { passed: boolean; score: number; reason: string } {
  if (expectedTools.length === 0) {
    return { passed: true, score: 1, reason: "no expected tool trajectory" };
  }
  if (mode === "exact") {
    const passed =
      actualTools.length === expectedTools.length &&
      actualTools.every((tool, idx) => tool === expectedTools[idx]);
    return {
      passed,
      score: passed ? 1 : 0,
      reason: passed ? "exact match" : `expected [${expectedTools.join(", ")}], got [${actualTools.join(", ")}]`,
    };
  }
  if (mode === "in_order") {
    let cursor = 0;
    for (const tool of actualTools) {
      if (cursor < expectedTools.length && tool === expectedTools[cursor]) {
        cursor += 1;
      }
    }
    const score = cursor / expectedTools.length;
    const passed = cursor === expectedTools.length;
    return {
      passed,
      score,
      reason: passed
        ? "all expected tools invoked in order"
        : `matched ${cursor}/${expectedTools.length} tools in order`,
    };
  }
  const actualSet = new Set(actualTools);
  const hits = expectedTools.filter((tool) => actualSet.has(tool)).length;
  const score = hits / expectedTools.length;
  const passed = hits === expectedTools.length;
  return {
    passed,
    score,
    reason: passed ? "all expected tools invoked (any order)" : `matched ${hits}/${expectedTools.length} tools`,
  };
}

export * from "./scenario-ir.js";
export * from "./factory-adapters.js";
export * from "./enterprise-guardrails.js";
export * from "./voice-realtime.js";
export * from "./secret-provider.js";
export * from "./multiplayer-rooms.js";
export * from "./encrypted-at-rest.js";
export * from "./step-up-auth.js";
export * from "./patch-bus.js";
export * from "./site-descriptor.js";
