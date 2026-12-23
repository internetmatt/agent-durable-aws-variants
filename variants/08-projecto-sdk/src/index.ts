import crypto from "node:crypto";
import {
  assertIndependentVerifier,
  type CheckpointRecord,
  type CheckpointStore,
  type HarnessHook,
  type HarnessTurnContext,
  type OtelCompatibleSpan,
  type OutcomeReceipt,
  type ToolTrajectorySpan,
} from "@agent-durable/contracts";

export type FetchLike = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

export interface ProjectoSdkConfig {
  /** Base URL of your Projecto runtime (e.g. from PROJECTO_API_URL). */
  baseUrl: string;
  /** Optional bearer token resolved from env/secret manager (never logged or emitted). */
  token?: string;
  /** Project identifier attached to supply-chain metadata rows. */
  project?: string;
  /** Injectable fetch implementation for testing or custom transports. */
  fetchImpl?: FetchLike;
}

export interface ProjectoApprovalPacket {
  action: string;
  title: string;
  prompt: string;
  scopeRevision: string;
  callbackId?: string;
  ttlSeconds?: number;
  metadata?: Record<string, unknown>;
}

export interface ProjectoApprovalRecord {
  id: string;
  status: "pending" | "approved" | "rejected" | "expired";
  scopeRevision: string;
}

export interface ProjectoSupplyChainTransaction {
  type: "agent_activity";
  project: string;
  traceId: string;
  kind: string;
  /** Metadata only (digests, tool names, counts, durations — never raw prompts or tokens). */
  meta: Record<string, unknown>;
}

/**
 * Treats a Projecto runtime as a programmable SDK alongside @projecto/core
 * (./client, ./sessions, ./memory, ./hooks, ./local):
 * - Opens HITL approval tickets with immutable scopeRevision
 * - Emits metadata-only supply-chain trace transactions
 * - Records verified OutcomeReceipts (builder !== verifier)
 * - Persists/loads session checkpoints
 */
export class ProjectoSdkClient {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly project: string;
  private readonly fetchImpl: FetchLike;

  constructor(config: ProjectoSdkConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.token = config.token;
    this.project = config.project ?? "durable-agent";
    this.fetchImpl = config.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  }

  private async request<T>(method: string, route: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const res = await this.fetchImpl(`${this.baseUrl}${route}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`Projecto SDK HTTP ${res.status} on ${method} ${route}: ${detail.slice(0, 200)}`);
    }
    return (await res.json()) as T;
  }

  async createApproval(packet: ProjectoApprovalPacket): Promise<ProjectoApprovalRecord> {
    return this.request<ProjectoApprovalRecord>("POST", "/api/projecto/approvals", {
      action: packet.action,
      title: packet.title,
      prompt: packet.prompt,
      scopeRevision: packet.scopeRevision,
      ttlMs: (packet.ttlSeconds ?? 3600) * 1000,
      packet: {
        ...(packet.metadata ?? {}),
        ...(packet.callbackId ? { callbackId: packet.callbackId } : {}),
      },
    });
  }

  async emitSupplyChainTransaction(tx: Omit<ProjectoSupplyChainTransaction, "project">): Promise<void> {
    await this.request("POST", "/api/supply-chain/transaction", {
      ...tx,
      project: this.project,
    });
  }

  async recordOutcomeReceipt(receipt: OutcomeReceipt): Promise<OutcomeReceipt> {
    assertIndependentVerifier(receipt);
    return this.request<OutcomeReceipt>("POST", "/api/projecto/harness-sessions/receipts", receipt);
  }

  async putCheckpoint(record: CheckpointRecord, payload: Record<string, unknown>): Promise<CheckpointRecord> {
    return this.request<CheckpointRecord>(
      "PUT",
      `/api/projecto/sessions/${encodeURIComponent(record.sessionId)}/checkpoints/${encodeURIComponent(record.checkpointId)}`,
      { record, payload },
    );
  }

  async getCheckpoint(
    tenantId: string,
    sessionId: string,
    checkpointId?: string,
  ): Promise<{ record: CheckpointRecord; payload: Record<string, unknown> } | null> {
    const query = checkpointId
      ? `?tenantId=${encodeURIComponent(tenantId)}&checkpointId=${encodeURIComponent(checkpointId)}`
      : `?tenantId=${encodeURIComponent(tenantId)}`;
    const res = await this.request<{ record: CheckpointRecord; payload: Record<string, unknown> } | null>(
      "GET",
      `/api/projecto/sessions/${encodeURIComponent(sessionId)}/checkpoints${query}`,
    );
    return res;
  }

  /** Inspect Projecto local runtime health (local infra / swarm readiness). */
  async getRuntimeHealth(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("GET", "/api/health");
  }

  /** Trigger a batch eval run on Projecto's /api/eval/runs surface. */
  async startEvalRun(input: {
    targetId: string;
    dataset: string;
    attemptsPerCase?: number;
  }): Promise<{ runId: string }> {
    return this.request<{ runId: string }>("POST", "/api/eval/runs", input);
  }

  async getEvalRun(runId: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("GET", `/api/eval/runs/${encodeURIComponent(runId)}`);
  }

  /** Dispatch a model/swarm loop job to Projecto's orchestrator. */
  async dispatchLoop(input: {
    prompt: string;
    definitionOfDone?: string;
    maxRounds?: number;
    builderModel?: string;
    judgeModel?: string;
  }): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("POST", "/api/orchestrator/loops", input);
  }

  /** Read recent runtime logs / timeline events from Projecto. */
  async getTimeline(limit = 20): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("GET", `/api/timeline?limit=${limit}`);
  }
}

/**
 * HarnessHook that streams metadata-only ordered tool trajectory spans into Projecto's
 * supply-chain transaction log AND optionally mirrors standard OpenTelemetry spans so
 * Strands Evals (`strands-evals optimize`) can evaluate and optimize Projecto SDK agents.
 */
export class ProjectoSupplyChainHook implements HarnessHook {
  readonly name = "projecto-supply-chain-hook";
  readonly otelSpans: OtelCompatibleSpan[] = [];

  constructor(
    private readonly sdk: ProjectoSdkClient,
    private readonly onOtelSpan?: (span: OtelCompatibleSpan) => Promise<void> | void,
  ) {}

  async afterTool(ctx: HarnessTurnContext, span: ToolTrajectorySpan): Promise<void> {
    const now = Date.now();
    const otelSpan: OtelCompatibleSpan = {
      traceId: ctx.traceId,
      spanId: crypto.randomBytes(8).toString("hex"),
      name: `tool.${span.toolName}`,
      kind: "internal",
      startTimeUnixMs: Math.max(0, now - span.durationMs),
      endTimeUnixMs: now,
      status: span.status === "ok" ? "ok" : "error",
      attributes: {
        "gen_ai.tool.name": span.toolName,
        "tool.index": span.index,
        "tool.status": span.status,
        "projecto.session_id": ctx.sessionId,
        "projecto.turn": ctx.turn,
      },
    };
    this.otelSpans.push(otelSpan);
    await this.onOtelSpan?.(otelSpan);

    await this.sdk.emitSupplyChainTransaction({
      type: "agent_activity",
      traceId: ctx.traceId,
      kind: "tool.span",
      meta: {
        sessionId: ctx.sessionId,
        turn: ctx.turn,
        index: span.index,
        toolName: span.toolName,
        status: span.status,
        durationMs: span.durationMs,
        inputDigest: span.inputDigest,
        outputDigest: span.outputDigest,
      },
    });
  }

  async onTurnComplete(ctx: HarnessTurnContext, trajectory: ToolTrajectorySpan[]): Promise<void> {
    await this.sdk.emitSupplyChainTransaction({
      type: "agent_activity",
      traceId: ctx.traceId,
      kind: "turn.complete",
      meta: {
        sessionId: ctx.sessionId,
        turn: ctx.turn,
        tokensUsed: ctx.tokensUsed,
        estimatedCostUsd: ctx.estimatedCostUsd,
        toolSequence: trajectory.map((t) => t.toolName),
      },
    });
  }
}

/** CheckpointStore implementation delegating persistence to Projecto as an SDK. */
export class ProjectoCheckpointStore implements CheckpointStore {
  constructor(private readonly sdk: ProjectoSdkClient) {}

  put(record: CheckpointRecord, payload: Record<string, unknown>): Promise<CheckpointRecord> {
    return this.sdk.putCheckpoint(record, payload);
  }

  get(tenantId: string, sessionId: string, checkpointId?: string) {
    return this.sdk.getCheckpoint(tenantId, sessionId, checkpointId);
  }

  async listHistory(_tenantId: string, _sessionId: string): Promise<CheckpointRecord[]> {
    return [];
  }
}

/**
 * Optional bridge for connecting an AWS Lambda Durable Function's `waitForCallback`
 * submitter to Projecto's HITL approval queue via ProjectoSdkClient.
 */
export function createProjectoApprovalNotifier(sdk: ProjectoSdkClient) {
  return async (packet: {
    callbackId: string;
    sessionId: string;
    action: string;
    prompt: string;
    scopeRevision: string;
  }): Promise<void> => {
    await sdk.createApproval({
      action: packet.action,
      title: `Durable agent approval: ${packet.action}`,
      prompt: packet.prompt,
      scopeRevision: packet.scopeRevision,
      callbackId: packet.callbackId,
      metadata: { sessionId: packet.sessionId },
    });
  };
}
