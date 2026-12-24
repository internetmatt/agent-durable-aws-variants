import { sha256Hex, type DurableStepRunner } from "@agent-durable/contracts";

/**
 * Optional, strictly non-authoritative cache (Handoff §1 & A04):
 * May be enabled, absent, or fail mid-run without corrupting claim locks,
 * approvals, checkpoints, or PR idempotency.
 */
export interface OptionalRedisCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
}

export interface RunClaimRecord {
  runId: string;
  traceId: string;
  status: "awaiting_approval" | "approved" | "claimed" | "pr_opened" | "rejected" | "expired";
  claimedBy?: string;
  artifactUri?: string;
  artifactSha256?: string;
  prNumber?: number;
  prUrl?: string;
}

/**
 * Authoritative DynamoDB-style conditional claim & run state store.
 * Mirrors DynamoDB `ConditionExpression: status = :approved AND attribute_not_exists(claimedBy)`.
 */
export class ConditionalRunClaimStore {
  private readonly records = new Map<string, RunClaimRecord>();

  seed(record: RunClaimRecord): void {
    this.records.set(record.runId, { ...record });
  }

  get(runId: string): RunClaimRecord | undefined {
    const r = this.records.get(runId);
    return r ? { ...r } : undefined;
  }

  /** Atomic conditional claim — Scenario 7: exactly one Spot wins a concurrent race. */
  async tryClaim(runId: string, spotId: string): Promise<{ claimed: true; record: RunClaimRecord } | { claimed: false; reason: string }> {
    const existing = this.records.get(runId);
    if (!existing) return { claimed: false, reason: "run_not_found" };
    if (existing.status !== "approved" || existing.claimedBy) {
      return { claimed: false, reason: `conditional_check_failed:${existing.status}:${existing.claimedBy ?? "none"}` };
    }
    const updated: RunClaimRecord = { ...existing, status: "claimed", claimedBy: spotId };
    this.records.set(runId, updated);
    return { claimed: true, record: { ...updated } };
  }

  async recordArtifacts(runId: string, artifactUri: string, artifactSha256: string): Promise<void> {
    const existing = this.records.get(runId);
    if (!existing) throw new Error(`Run not found: ${runId}`);
    this.records.set(runId, { ...existing, artifactUri, artifactSha256 });
  }

  async recordPrOpened(runId: string, prNumber: number, prUrl: string): Promise<void> {
    const existing = this.records.get(runId);
    if (!existing) throw new Error(`Run not found: ${runId}`);
    this.records.set(runId, { ...existing, status: "pr_opened", prNumber, prUrl });
  }
}

export interface FactoryDraftPr {
  number: number;
  url: string;
  branch: string;
  draft: true;
}

export interface DurableFactoryRunDeps {
  claimStore: ConditionalRunClaimStore;
  redisCache?: OptionalRedisCache;
  executeWorkAndUploadS3: (event: { runId: string; traceId: string; prompt: string }) => Promise<{
    artifactUri: string;
    artifactBytes: string;
  }>;
  /** Idempotency lookup: GET /repos/{owner}/{repo}/pulls?head={owner}:iggy/{traceId}&state=all */
  findExistingPrByBranch: (ownerRepo: string, branch: string) => Promise<FactoryDraftPr | null>;
  /** Deliberately draft-only PR creation — zero merge capability (human operator alone merges). */
  openDraftPr: (input: {
    ownerRepo: string;
    branch: string;
    traceId: string;
    artifactUri: string;
    artifactSha256: string;
  }) => Promise<FactoryDraftPr>;
}

export interface DurableFactoryRunEvent {
  runId: string;
  traceId: string;
  ownerRepo: string;
  prompt: string;
}

export interface DurableFactoryRunResult {
  runId: string;
  traceId: string;
  branch: string;
  artifactUri: string;
  artifactSha256: string;
  pr: FactoryDraftPr;
  reconciledExistingPr: boolean;
}

/**
 * A04-hardened durable factory workflow:
 * 1. Deterministic branch name `iggy/<traceId>` guarantees stable downstream idempotency.
 * 2. Work + S3 artifact upload runs in `context.step("work-and-upload-s3")` (never re-run on crash).
 * 3. PR creation runs in `context.step("open-or-reconcile-draft-pr")` with check-or-create reconciliation:
 *    if a Spot crashed AFTER GitHub created the PR but BEFORE the durable checkpoint committed,
 *    replaying finds the existing PR by branch and never opens a duplicate.
 * 4. Optional Redis cache failures are swallowed safely (non-authoritative cache only).
 */
export function createDurableFactoryRunWorkflow(deps: DurableFactoryRunDeps) {
  return async (
    event: DurableFactoryRunEvent,
    durable: DurableStepRunner,
  ): Promise<DurableFactoryRunResult> => {
    const branch = `iggy/${event.traceId}`;

    // Best-effort optional cache touch — must never fail or govern execution if Redis is absent/down
    try {
      await deps.redisCache?.get(`factory:run:${event.runId}`);
    } catch {
      // Redis is optional and non-authoritative (Handoff §1 / A04)
    }

    const artifact = await durable.step("work-and-upload-s3", async () => {
      const res = await deps.executeWorkAndUploadS3({
        runId: event.runId,
        traceId: event.traceId,
        prompt: event.prompt,
      });
      const artifactSha256 = sha256Hex(res.artifactBytes);
      await deps.claimStore.recordArtifacts(event.runId, res.artifactUri, artifactSha256);
      return { artifactUri: res.artifactUri, artifactSha256 };
    });

    const prOutcome = await durable.step("open-or-reconcile-draft-pr", async () => {
      const existing = await deps.findExistingPrByBranch(event.ownerRepo, branch);
      if (existing) {
        await deps.claimStore.recordPrOpened(event.runId, existing.number, existing.url);
        return { pr: existing, reconciledExistingPr: true };
      }
      const created = await deps.openDraftPr({
        ownerRepo: event.ownerRepo,
        branch,
        traceId: event.traceId,
        artifactUri: artifact.artifactUri,
        artifactSha256: artifact.artifactSha256,
      });
      await deps.claimStore.recordPrOpened(event.runId, created.number, created.url);
      return { pr: created, reconciledExistingPr: false };
    });

    try {
      await deps.redisCache?.set(`factory:run:${event.runId}:pr`, String(prOutcome.pr.number), 300);
    } catch {
      // Redis loss mid-run must not corrupt completion
    }

    return {
      runId: event.runId,
      traceId: event.traceId,
      branch,
      artifactUri: artifact.artifactUri,
      artifactSha256: artifact.artifactSha256,
      pr: prOutcome.pr,
      reconciledExistingPr: prOutcome.reconciledExistingPr,
    };
  };
}
