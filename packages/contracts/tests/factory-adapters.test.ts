import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  LinearIntakeCoordinator,
  SentryFactoryAdapter,
  SlackApprovalGateway,
  computeHmacSha256Hex,
  computeSlackSignature,
  type FactoryIntakeRun,
  type SentryCapturedErrorEvent,
} from "../src/index.ts";

describe("Software-factory Slack / Linear / Sentry contract adapters (Scenarios 4, 5, 6, 9, 11-14)", () => {
  const secret = "test-signing-secret-v0";
  const allowlist = ["U_OPERATOR_1"];

  it("refuses forged, unsigned, and stale Slack approval requests (Scenario 4)", () => {
    const gateway = new SlackApprovalGateway();
    const pending = gateway.createPendingApproval({
      runId: "run-s4",
      traceId: "tr-s4",
      action: "factory.start",
      packet: { repo: "example/app", task: "fix link" },
      ttlSeconds: 3600,
      nowEpochSeconds: 10_000,
    });

    const payload = {
      runId: "run-s4",
      actorId: "U_OPERATOR_1",
      decision: "approved" as const,
      action: "factory.start",
      scopeRevision: pending.scopeRevision,
      deliveryId: "deliv-1",
    };
    const rawBody = JSON.stringify(payload);

    // Unsigned
    const missing = gateway.handleSignedSlackAction({
      signingSecret: secret,
      approverAllowlist: allowlist,
      timestampSeconds: 10_010,
      rawBody,
      signatureHeader: undefined,
      payload,
      nowEpochSeconds: 10_010,
    });
    assert.equal(missing.accepted, false);
    assert.equal(missing.reason, "missing_signature");
    assert.equal(gateway.get("run-s4")?.status, "awaiting_approval");

    // Forged signature
    const forged = gateway.handleSignedSlackAction({
      signingSecret: secret,
      approverAllowlist: allowlist,
      timestampSeconds: 10_010,
      rawBody,
      signatureHeader: "v0=deadbeef",
      payload,
      nowEpochSeconds: 10_010,
    });
    assert.equal(forged.accepted, false);
    assert.equal(forged.reason, "invalid_signature");
    assert.equal(gateway.get("run-s4")?.status, "awaiting_approval");

    // Stale timestamp (> 300s skew)
    const staleSig = computeSlackSignature(secret, 9_500, rawBody);
    const stale = gateway.handleSignedSlackAction({
      signingSecret: secret,
      approverAllowlist: allowlist,
      timestampSeconds: 9_500,
      rawBody,
      signatureHeader: staleSig,
      payload,
      nowEpochSeconds: 10_010,
    });
    assert.equal(stale.accepted, false);
    assert.equal(stale.reason, "timestamp_out_of_window");
    assert.equal(gateway.get("run-s4")?.status, "awaiting_approval");
  });

  it("refuses unauthorized approvers and keeps run awaiting_approval (Scenario 5)", () => {
    const gateway = new SlackApprovalGateway();
    const pending = gateway.createPendingApproval({
      runId: "run-s5",
      traceId: "tr-s5",
      action: "factory.start",
      packet: { repo: "example/app" },
      ttlSeconds: 3600,
      nowEpochSeconds: 10_000,
    });

    const payload = {
      runId: "run-s5",
      actorId: "U_NOT_ALLOWED",
      decision: "approved" as const,
      action: "factory.start",
      scopeRevision: pending.scopeRevision,
      deliveryId: "deliv-2",
    };
    const rawBody = JSON.stringify(payload);
    const sig = computeSlackSignature(secret, 10_020, rawBody);

    const out = gateway.handleSignedSlackAction({
      signingSecret: secret,
      approverAllowlist: allowlist,
      timestampSeconds: 10_020,
      rawBody,
      signatureHeader: sig,
      payload,
      nowEpochSeconds: 10_020,
    });
    assert.equal(out.accepted, false);
    assert.equal(out.reason, "approver_not_allowed");
    assert.equal(out.shouldTriggerWork, false);
    assert.equal(gateway.get("run-s5")?.status, "awaiting_approval");
  });

  it("handles duplicate Slack Approve retries idempotently (Scenario 6)", () => {
    const gateway = new SlackApprovalGateway();
    const pending = gateway.createPendingApproval({
      runId: "run-s6",
      traceId: "tr-s6",
      action: "factory.start",
      packet: { repo: "example/app" },
      ttlSeconds: 3600,
      nowEpochSeconds: 10_000,
    });

    const payload = {
      runId: "run-s6",
      actorId: "U_OPERATOR_1",
      decision: "approved" as const,
      action: "factory.start",
      scopeRevision: pending.scopeRevision,
      deliveryId: "deliv-6a",
    };
    const rawBody = JSON.stringify(payload);
    const sig = computeSlackSignature(secret, 10_030, rawBody);

    const first = gateway.handleSignedSlackAction({
      signingSecret: secret,
      approverAllowlist: allowlist,
      timestampSeconds: 10_030,
      rawBody,
      signatureHeader: sig,
      payload,
      nowEpochSeconds: 10_030,
    });
    assert.deepEqual(first, {
      accepted: true,
      duplicate: false,
      status: "approved",
      shouldTriggerWork: true,
    });

    const retry = gateway.handleSignedSlackAction({
      signingSecret: secret,
      approverAllowlist: allowlist,
      timestampSeconds: 10_035,
      rawBody,
      signatureHeader: computeSlackSignature(secret, 10_035, rawBody),
      payload: { ...payload, deliveryId: "deliv-6b" },
      nowEpochSeconds: 10_035,
    });
    assert.deepEqual(retry, {
      accepted: true,
      duplicate: true,
      status: "approved",
      shouldTriggerWork: false,
    });

    const conflictPayload = { ...payload, decision: "rejected" as const, deliveryId: "deliv-6c" };
    const conflictRaw = JSON.stringify(conflictPayload);
    const conflict = gateway.handleSignedSlackAction({
      signingSecret: secret,
      approverAllowlist: allowlist,
      timestampSeconds: 10_040,
      rawBody: conflictRaw,
      signatureHeader: computeSlackSignature(secret, 10_040, conflictRaw),
      payload: conflictPayload,
      nowEpochSeconds: 10_040,
    });
    assert.equal(conflict.accepted, false);
    assert.equal(conflict.duplicate, true);
    assert.equal(conflict.reason, "already_decided");
  });

  it("sweeps expired approvals and notifies Slack once (Scenario 9)", async () => {
    const gateway = new SlackApprovalGateway();
    gateway.createPendingApproval({
      runId: "run-s9",
      traceId: "tr-s9",
      action: "factory.start",
      packet: { repo: "example/app" },
      ttlSeconds: 600,
      nowEpochSeconds: 1_000,
    });

    const notices: Array<{ runId: string; status: string }> = [];
    const firstSweep = await gateway.sweepExpiredApprovals(1_601, async (ev) => {
      notices.push({ runId: ev.runId, status: ev.status });
    });
    assert.deepEqual(firstSweep, ["run-s9"]);
    assert.equal(gateway.get("run-s9")?.status, "expired");
    assert.equal(notices.length, 1);

    const secondSweep = await gateway.sweepExpiredApprovals(1_700, async (ev) => {
      notices.push({ runId: ev.runId, status: ev.status });
    });
    assert.deepEqual(secondSweep, []);
    assert.equal(notices.length, 1);
  });

  it("deduplicates Linear issue intake and links back Slack + draft PR with trace id (Scenarios 11 & 13)", async () => {
    const coordinator = new LinearIntakeCoordinator();
    const comments: Array<{ issueId: string; body: string }> = [];
    const createdRuns: FactoryIntakeRun[] = [];
    const event = {
      issueId: "LIN-101",
      issueUrl: "https://linear.app/team/issue/LIN-101",
      title: "Fix broken sites link",
      labels: ["iggy", "bug"],
    };
    const rawBody = JSON.stringify(event);
    const sig = computeHmacSha256Hex("linear-secret", rawBody);

    const bad = await coordinator.handleIssueLabelEvent({
      webhookSecret: "linear-secret",
      rawBody,
      signatureHeader: "bad",
      event,
      triggerLabel: "iggy",
      createRun: async ({ source }) => ({
        runId: "run-lin-1",
        traceId: "tr-lin-1",
        status: "awaiting_approval",
        source,
        slackApprovalUrl: "https://slack.example/archives/C1/p1",
      }),
      postLinearComment: (issueId, body) => {
        comments.push({ issueId, body });
      },
    });
    assert.equal(bad.accepted, false);
    assert.equal(bad.reason, "invalid_signature");

    const first = await coordinator.handleIssueLabelEvent({
      webhookSecret: "linear-secret",
      rawBody,
      signatureHeader: sig,
      event,
      triggerLabel: "iggy",
      createRun: async ({ source }) => {
        const run: FactoryIntakeRun = {
          runId: "run-lin-1",
          traceId: "tr-lin-1",
          status: "awaiting_approval",
          source,
          slackApprovalUrl: "https://slack.example/archives/C1/p1",
        };
        createdRuns.push(run);
        return run;
      },
      postLinearComment: (issueId, body) => {
        comments.push({ issueId, body });
      },
    });
    assert.equal(first.accepted, true);
    assert.equal(first.created, true);
    assert.equal(first.duplicate, false);
    assert.equal(first.run?.source.kind, "linear");
    assert.equal(comments.length, 1);
    assert.ok(comments[0]?.body.includes("https://slack.example/archives/C1/p1"));

    // Re-labelling does not create a second run
    const second = await coordinator.handleIssueLabelEvent({
      webhookSecret: "linear-secret",
      rawBody,
      signatureHeader: sig,
      event,
      triggerLabel: "iggy",
      createRun: async ({ source }) => {
        const run: FactoryIntakeRun = {
          runId: "run-lin-2",
          traceId: "tr-lin-2",
          status: "awaiting_approval",
          source,
          slackApprovalUrl: "https://slack.example/archives/C1/p2",
        };
        createdRuns.push(run);
        return run;
      },
      postLinearComment: (issueId, body) => {
        comments.push({ issueId, body });
      },
    });
    assert.equal(second.accepted, true);
    assert.equal(second.created, false);
    assert.equal(second.duplicate, true);
    assert.equal(createdRuns.length, 1);

    // Draft PR linkback includes PR link and trace id (deduplicated)
    const link1 = await coordinator.notifyDraftPrOpened({
      issueId: "LIN-101",
      prUrl: "https://github.com/example/app/pull/42",
      traceId: "tr-lin-1",
      postLinearComment: (issueId, body) => {
        comments.push({ issueId, body });
      },
    });
    const link2 = await coordinator.notifyDraftPrOpened({
      issueId: "LIN-101",
      prUrl: "https://github.com/example/app/pull/42",
      traceId: "tr-lin-1",
      postLinearComment: (issueId, body) => {
        comments.push({ issueId, body });
      },
    });
    assert.deepEqual(link1, { posted: true, duplicate: false });
    assert.deepEqual(link2, { posted: false, duplicate: true });
    assert.ok(comments[1]?.body.includes("pull/42"));
    assert.ok(comments[1]?.body.includes("tr-lin-1"));
  });

  it("validates Sentry issue intake and emits trace-tagged Spot step failures preserving checkpoint (Scenarios 12 & 14)", async () => {
    const sentry = new SentryFactoryAdapter();
    const issueEvent = {
      issueId: "SENTRY-77",
      issueUrl: "https://sentry.example/issues/77",
      project: "factory-app",
      title: "TypeError in handler",
    };
    const rawBody = JSON.stringify(issueEvent);
    const sig = computeHmacSha256Hex("sentry-secret", rawBody);

    const disallowed = await sentry.handleIssueWebhook({
      clientSecret: "sentry-secret",
      rawBody,
      signatureHeader: sig,
      event: issueEvent,
      allowedProjects: ["other-project"],
      createRun: async ({ source }) => ({
        runId: "run-s-0",
        traceId: "tr-s-0",
        status: "awaiting_approval",
        source,
        slackApprovalUrl: "https://slack.example/p0",
      }),
    });
    assert.equal(disallowed.accepted, false);
    assert.equal(disallowed.reason, "project_not_allowed");

    const ok = await sentry.handleIssueWebhook({
      clientSecret: "sentry-secret",
      rawBody,
      signatureHeader: sig,
      event: issueEvent,
      allowedProjects: ["factory-app"],
      createRun: async ({ source }) => ({
        runId: "run-s-1",
        traceId: "tr-s-1",
        status: "awaiting_approval",
        source,
        slackApprovalUrl: "https://slack.example/p1",
      }),
    });
    assert.equal(ok.accepted, true);
    assert.equal(ok.created, true);
    assert.equal(ok.run?.status, "awaiting_approval");
    assert.equal(ok.run?.source.kind, "sentry");

    const captured: SentryCapturedErrorEvent[] = [];
    const failure = await sentry.captureSpotStepFailure({
      traceId: "tr-s-1",
      runId: "run-s-1",
      stepName: "open-or-reconcile-draft-pr",
      lastCheckpointId: "ckpt-work-done",
      error: new Error("github_502"),
      sendSentryEvent: async (ev) => {
        captured.push(ev);
      },
    });
    assert.equal(failure.reported, true);
    assert.equal(failure.preservedCheckpointId, "ckpt-work-done");
    assert.equal(captured.length, 1);
    assert.equal(captured[0]?.tags.trace_id, "tr-s-1");
    assert.equal(captured[0]?.tags.last_checkpoint_id, "ckpt-work-done");
  });
});
