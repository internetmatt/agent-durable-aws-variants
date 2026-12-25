import crypto from "node:crypto";
import { computeScopeRevision } from "./index.js";

// ─── Shared Constant-Time HMAC Helpers ───────────────────────────────────────

export function computeHmacSha256Hex(secret: string, rawBody: string): string {
  return crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

function timingSafeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyHmacSha256Hex(
  secret: string,
  rawBody: string,
  signatureHeader: string | undefined,
): boolean {
  if (!secret || !signatureHeader) return false;
  const normalized = signatureHeader.trim().toLowerCase().replace(/^sha256=/, "");
  const expected = computeHmacSha256Hex(secret, rawBody).toLowerCase();
  return timingSafeEqualUtf8(expected, normalized);
}

// ─── Slack HMAC, Allowlist, Idempotency & Expiry Sweep (Scenarios 4, 5, 6, 9) ─

export function computeSlackSignature(
  signingSecret: string,
  timestampSeconds: number,
  rawBody: string,
): string {
  const basestring = `v0:${timestampSeconds}:${rawBody}`;
  return `v0=${computeHmacSha256Hex(signingSecret, basestring)}`;
}

export type SlackSignatureFailureReason =
  | "missing_signature"
  | "invalid_timestamp"
  | "timestamp_out_of_window"
  | "invalid_signature";

export function verifySlackSignature(input: {
  signingSecret: string;
  timestampSeconds: number;
  rawBody: string;
  signatureHeader: string | undefined;
  nowEpochSeconds?: number;
  maxSkewSeconds?: number;
}): { ok: true } | { ok: false; reason: SlackSignatureFailureReason } {
  if (!input.signatureHeader || !input.signatureHeader.trim()) {
    return { ok: false, reason: "missing_signature" };
  }
  if (!Number.isFinite(input.timestampSeconds) || input.timestampSeconds <= 0) {
    return { ok: false, reason: "invalid_timestamp" };
  }
  const now = input.nowEpochSeconds ?? Math.floor(Date.now() / 1000);
  const maxSkew = input.maxSkewSeconds ?? 300;
  if (Math.abs(now - input.timestampSeconds) > maxSkew) {
    return { ok: false, reason: "timestamp_out_of_window" };
  }
  const expected = computeSlackSignature(input.signingSecret, input.timestampSeconds, input.rawBody);
  if (!timingSafeEqualUtf8(expected, input.signatureHeader.trim())) {
    return { ok: false, reason: "invalid_signature" };
  }
  return { ok: true };
}

export type PendingApprovalStatus =
  | "awaiting_approval"
  | "approved"
  | "rejected"
  | "expired"
  | "superseded";

export interface SlackApprovalRecord {
  runId: string;
  traceId: string;
  action: string;
  scopeRevision: string;
  status: PendingApprovalStatus;
  expiresAtEpochSeconds: number;
  decidedBy?: string;
  decidedAtEpochSeconds?: number;
  supersededAtEpochSeconds?: number;
  supersededReason?: string;
  deliveryId?: string;
  expiryNotified?: boolean;
}

export interface SlackApprovalActionPayload {
  runId: string;
  actorId: string;
  decision: "approved" | "rejected";
  action: string;
  scopeRevision: string;
  deliveryId: string;
}

export interface SlackActionOutcome {
  accepted: boolean;
  duplicate: boolean;
  status: PendingApprovalStatus;
  shouldTriggerWork: boolean;
  reason?: string;
}

export class SlackApprovalGateway {
  private readonly records = new Map<string, SlackApprovalRecord>();

  createPendingApproval(input: {
    runId: string;
    traceId: string;
    action: string;
    packet: Record<string, unknown>;
    ttlSeconds: number;
    nowEpochSeconds: number;
  }): SlackApprovalRecord {
    const scopeRevision = computeScopeRevision(input.action, input.packet);
    const record: SlackApprovalRecord = {
      runId: input.runId,
      traceId: input.traceId,
      action: input.action,
      scopeRevision,
      status: "awaiting_approval",
      expiresAtEpochSeconds: input.nowEpochSeconds + input.ttlSeconds,
      expiryNotified: false,
    };
    this.records.set(input.runId, record);
    return { ...record };
  }

  get(runId: string): SlackApprovalRecord | undefined {
    const rec = this.records.get(runId);
    return rec ? { ...rec } : undefined;
  }

  handleSignedSlackAction(input: {
    signingSecret: string;
    approverAllowlist: readonly string[];
    timestampSeconds: number;
    rawBody: string;
    signatureHeader: string | undefined;
    payload: SlackApprovalActionPayload;
    nowEpochSeconds: number;
    maxSkewSeconds?: number;
  }): SlackActionOutcome {
    const rec = this.records.get(input.payload.runId);
    const sigCheck = verifySlackSignature({
      signingSecret: input.signingSecret,
      timestampSeconds: input.timestampSeconds,
      rawBody: input.rawBody,
      signatureHeader: input.signatureHeader,
      nowEpochSeconds: input.nowEpochSeconds,
      maxSkewSeconds: input.maxSkewSeconds,
    });
    if (!sigCheck.ok) {
      return {
        accepted: false,
        duplicate: false,
        status: rec?.status ?? "awaiting_approval",
        shouldTriggerWork: false,
        reason: sigCheck.reason,
      };
    }

    if (!input.approverAllowlist.includes(input.payload.actorId)) {
      return {
        accepted: false,
        duplicate: false,
        status: rec?.status ?? "awaiting_approval",
        shouldTriggerWork: false,
        reason: "approver_not_allowed",
      };
    }

    if (!rec) {
      return {
        accepted: false,
        duplicate: false,
        status: "awaiting_approval",
        shouldTriggerWork: false,
        reason: "run_not_found",
      };
    }

    if (input.payload.action !== rec.action || input.payload.scopeRevision !== rec.scopeRevision) {
      return {
        accepted: false,
        duplicate: false,
        status: rec.status,
        shouldTriggerWork: false,
        reason: "scope_revision_mismatch",
      };
    }

    if (rec.status === "approved" || rec.status === "rejected") {
      if (rec.status === input.payload.decision) {
        return {
          accepted: true,
          duplicate: true,
          status: rec.status,
          shouldTriggerWork: false,
        };
      }
      return {
        accepted: false,
        duplicate: true,
        status: rec.status,
        shouldTriggerWork: false,
        reason: "already_decided",
      };
    }

    if (rec.status === "superseded") {
      return {
        accepted: false,
        duplicate: false,
        status: rec.status,
        shouldTriggerWork: false,
        reason: "approval_superseded",
      };
    }

    if (rec.status === "expired" || input.nowEpochSeconds >= rec.expiresAtEpochSeconds) {
      return {
        accepted: false,
        duplicate: false,
        status: rec.status,
        shouldTriggerWork: false,
        reason: "approval_expired",
      };
    }

    rec.status = input.payload.decision;
    rec.decidedBy = input.payload.actorId;
    rec.decidedAtEpochSeconds = input.nowEpochSeconds;
    rec.deliveryId = input.payload.deliveryId;

    return {
      accepted: true,
      duplicate: false,
      status: rec.status,
      shouldTriggerWork: rec.status === "approved",
    };
  }

  /** Marks a pending approval as `superseded` (e.g. target Site/PR edited before sign-off). */
  supersedePendingApproval(
    runId: string,
    nowEpochSeconds: number,
    reason = "target_modified",
  ): { superseded: boolean; record?: SlackApprovalRecord } {
    const rec = this.records.get(runId);
    if (!rec || rec.status !== "awaiting_approval") {
      return { superseded: false, ...(rec ? { record: { ...rec } } : {}) };
    }
    rec.status = "superseded";
    rec.supersededAtEpochSeconds = nowEpochSeconds;
    rec.supersededReason = reason;
    return { superseded: true, record: { ...rec } };
  }

  /** Bulk-supersedes all pending approvals matching a predicate. */
  supersedeMatching(
    predicate: (record: SlackApprovalRecord) => boolean,
    nowEpochSeconds: number,
    reason = "target_modified",
  ): string[] {
    const supersededIds: string[] = [];
    for (const rec of this.records.values()) {
      if (rec.status === "awaiting_approval" && predicate({ ...rec })) {
        rec.status = "superseded";
        rec.supersededAtEpochSeconds = nowEpochSeconds;
        rec.supersededReason = reason;
        supersededIds.push(rec.runId);
      }
    }
    return supersededIds;
  }

  async sweepExpiredApprovals(
    nowEpochSeconds: number,
    notifySlack: (event: {
      runId: string;
      traceId: string;
      status: "expired";
      reason: "approval_timeout";
    }) => Promise<void> | void,
  ): Promise<string[]> {
    const expiredIds: string[] = [];
    for (const rec of this.records.values()) {
      if (rec.status === "awaiting_approval" && nowEpochSeconds >= rec.expiresAtEpochSeconds) {
        rec.status = "expired";
        if (!rec.expiryNotified) {
          rec.expiryNotified = true;
          await notifySlack({
            runId: rec.runId,
            traceId: rec.traceId,
            status: "expired",
            reason: "approval_timeout",
          });
        }
        expiredIds.push(rec.runId);
      }
    }
    return expiredIds;
  }
}

// ─── Linear Webhook Intake & Draft-PR Linkback (Scenarios 11, 13) ────────────

export interface FactoryRunSource {
  kind: "linear" | "sentry";
  externalId: string;
  url: string;
  project?: string;
}

export interface FactoryIntakeRun {
  runId: string;
  traceId: string;
  status: "awaiting_approval";
  source: FactoryRunSource;
  slackApprovalUrl: string;
}

export interface LinearIssueLabelEvent {
  issueId: string;
  issueUrl: string;
  title: string;
  labels: string[];
}

export class LinearIntakeCoordinator {
  private readonly runsByDedupeKey = new Map<string, FactoryIntakeRun>();
  private readonly prLinkbacks = new Set<string>();

  async handleIssueLabelEvent(input: {
    webhookSecret: string;
    rawBody: string;
    signatureHeader: string | undefined;
    event: LinearIssueLabelEvent;
    triggerLabel: string;
    createRun: (args: {
      dedupeKey: string;
      title: string;
      source: FactoryRunSource;
    }) => Promise<FactoryIntakeRun> | FactoryIntakeRun;
    postLinearComment: (issueId: string, body: string) => Promise<void> | void;
  }): Promise<{
    accepted: boolean;
    created: boolean;
    duplicate: boolean;
    run?: FactoryIntakeRun;
    reason?: string;
  }> {
    if (!verifyHmacSha256Hex(input.webhookSecret, input.rawBody, input.signatureHeader)) {
      return { accepted: false, created: false, duplicate: false, reason: "invalid_signature" };
    }
    if (!input.event.labels.includes(input.triggerLabel)) {
      return { accepted: false, created: false, duplicate: false, reason: "trigger_label_absent" };
    }
    const dedupeKey = `linear:${input.event.issueId}:${input.triggerLabel}`;
    const existing = this.runsByDedupeKey.get(dedupeKey);
    if (existing) {
      return { accepted: true, created: false, duplicate: true, run: { ...existing } };
    }
    const run = await input.createRun({
      dedupeKey,
      title: input.event.title,
      source: {
        kind: "linear",
        externalId: input.event.issueId,
        url: input.event.issueUrl,
      },
    });
    this.runsByDedupeKey.set(dedupeKey, run);
    await input.postLinearComment(
      input.event.issueId,
      `Factory run ${run.runId} (trace ${run.traceId}) awaiting Slack approval: ${run.slackApprovalUrl}`,
    );
    return { accepted: true, created: true, duplicate: false, run: { ...run } };
  }

  /** Draft-PR linkback only; deliberately exposes zero merge methods. */
  async notifyDraftPrOpened(input: {
    issueId: string;
    prUrl: string;
    traceId: string;
    postLinearComment: (issueId: string, body: string) => Promise<void> | void;
  }): Promise<{ posted: boolean; duplicate: boolean }> {
    const key = `${input.issueId}:${input.prUrl}`;
    if (this.prLinkbacks.has(key)) {
      return { posted: false, duplicate: true };
    }
    this.prLinkbacks.add(key);
    await input.postLinearComment(
      input.issueId,
      `Draft PR opened for trace ${input.traceId}: ${input.prUrl}`,
    );
    return { posted: true, duplicate: false };
  }
}

// ─── Sentry Issue Intake & Trace-Tagged Error Reporting (Scenarios 12, 14) ───

export interface SentryIssueWebhookEvent {
  issueId: string;
  issueUrl: string;
  project: string;
  title: string;
}

export interface SentryCapturedErrorEvent {
  message: string;
  level: "error";
  tags: {
    trace_id: string;
    run_id: string;
    step_name: string;
    last_checkpoint_id: string;
  };
  extra: {
    errorName: string;
  };
}

export class SentryFactoryAdapter {
  private readonly runsByDedupeKey = new Map<string, FactoryIntakeRun>();

  async handleIssueWebhook(input: {
    clientSecret: string;
    rawBody: string;
    signatureHeader: string | undefined;
    event: SentryIssueWebhookEvent;
    allowedProjects: readonly string[];
    createRun: (args: {
      dedupeKey: string;
      title: string;
      source: FactoryRunSource;
    }) => Promise<FactoryIntakeRun> | FactoryIntakeRun;
  }): Promise<{
    accepted: boolean;
    created: boolean;
    duplicate: boolean;
    run?: FactoryIntakeRun;
    reason?: string;
  }> {
    if (!verifyHmacSha256Hex(input.clientSecret, input.rawBody, input.signatureHeader)) {
      return { accepted: false, created: false, duplicate: false, reason: "invalid_signature" };
    }
    if (!input.allowedProjects.includes(input.event.project)) {
      return { accepted: false, created: false, duplicate: false, reason: "project_not_allowed" };
    }
    const dedupeKey = `sentry:${input.event.project}:${input.event.issueId}`;
    const existing = this.runsByDedupeKey.get(dedupeKey);
    if (existing) {
      return { accepted: true, created: false, duplicate: true, run: { ...existing } };
    }
    const run = await input.createRun({
      dedupeKey,
      title: input.event.title,
      source: {
        kind: "sentry",
        externalId: input.event.issueId,
        project: input.event.project,
        url: input.event.issueUrl,
      },
    });
    this.runsByDedupeKey.set(dedupeKey, run);
    return { accepted: true, created: true, duplicate: false, run: { ...run } };
  }

  async captureSpotStepFailure(input: {
    traceId: string;
    runId: string;
    stepName: string;
    lastCheckpointId: string;
    error: unknown;
    sendSentryEvent: (event: SentryCapturedErrorEvent) => Promise<void> | void;
  }): Promise<{
    reported: true;
    preservedCheckpointId: string;
    event: SentryCapturedErrorEvent;
  }> {
    const errObj = input.error instanceof Error ? input.error : new Error(String(input.error));
    const event: SentryCapturedErrorEvent = {
      message: errObj.message,
      level: "error",
      tags: {
        trace_id: input.traceId,
        run_id: input.runId,
        step_name: input.stepName,
        last_checkpoint_id: input.lastCheckpointId,
      },
      extra: {
        errorName: errObj.name,
      },
    };
    await input.sendSentryEvent(event);
    return {
      reported: true,
      preservedCheckpointId: input.lastCheckpointId,
      event,
    };
  }
}
