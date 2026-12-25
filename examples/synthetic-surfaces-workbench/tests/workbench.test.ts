import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { computeHmacSha256Hex, computeSlackSignature } from "@agent-durable/contracts";
import type { WorkbenchSnapshot } from "../src/engine.js";
import { createWorkbenchServer } from "../src/server.js";

describe("Synthetic Multi-Surface Interaction Workbench", () => {
  const { server } = createWorkbenchServer();
  let baseUrl = "";

  before(async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  async function postJson<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200, `Expected 200 on ${path}, got ${res.status}`);
    return (await res.json()) as T;
  }

  it("1. serves HTML containing all 7 surfaces and seeded /api/state", async () => {
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    for (const label of [
      "Slack",
      "Discord",
      "Projecto Web",
      "Mobile",
      "Voice &amp; Speech",
      "Notifications",
      "Email",
    ]) {
      assert.ok(html.includes(label), `Missing surface label in HTML: ${label}`);
    }

    const openTag = "<script>";
    const closeTag = "</script>";
    const startIdx = html.indexOf(openTag);
    const endIdx = html.lastIndexOf(closeTag);
    assert.ok(startIdx >= 0 && endIdx > startIdx, "Missing inline <script> block in HTML");
    const scriptBody = html.slice(startIdx + openTag.length, endIdx);
    assert.doesNotThrow(() => new Function(scriptBody), "Inline <script> must parse cleanly");

    const stateRes = await fetch(`${baseUrl}/api/state`);
    assert.equal(stateRes.status, 200);
    const state = (await stateRes.json()) as WorkbenchSnapshot;
    assert.ok(state.slackMessages.length >= 3);
    assert.ok(state.discordMessages.length >= 2);
    assert.ok(state.emails.some((e) => e.category === "digest"));
    assert.ok(state.memory.length >= 2);
  });

  it("2. suspends deploy run and fans out synchronized cards to Slack, Discord, Mobile, Notifications, Email, and Voice", async () => {
    const res = await postJson<{
      run: { runId: string; status: string; modelCalls: number };
      state: WorkbenchSnapshot;
    }>("/api/runs/start", {
      prompt: "Deploy release v2 to prod",
      sourceSurface: "slack",
    });

    assert.equal(res.run.status, "awaiting_approval");
    assert.equal(res.run.modelCalls, 1);

    const { state } = res;
    assert.ok(state.slackMessages.some((m) => m.approvalCard?.runId === res.run.runId));
    assert.ok(state.discordMessages.some((m) => m.embed?.runId === res.run.runId));
    assert.ok(state.mobilePushes.some((p) => p.runId === res.run.runId && p.requiresAction));
    assert.ok(state.emails.some((e) => e.runId === res.run.runId && e.category === "approval"));
    assert.ok(state.notifications.some((n) => n.runId === res.run.runId && n.severity === "approval"));
    assert.equal(state.voice.snapshot.state, "speaking");
  });

  it("3. rejects forged HMAC signatures and untrusted actors without resuming the durable run", async () => {
    const stateBefore = (await (await fetch(`${baseUrl}/api/state`)).json()) as WorkbenchSnapshot;
    const runId = stateBefore.runs.find((r) => r.status === "awaiting_approval")!.runId;

    const forged = await postJson<{ accepted: boolean; reason?: string; state: WorkbenchSnapshot }>(
      "/api/approvals/decide",
      {
        runId,
        decision: "approved",
        actorId: "ops-lead",
        sourceSurface: "slack",
        tamperSignature: true,
      },
    );
    assert.equal(forged.accepted, false);
    assert.equal(forged.reason, "invalid_signature");

    const untrusted = await postJson<{ accepted: boolean; reason?: string; state: WorkbenchSnapshot }>(
      "/api/approvals/decide",
      {
        runId,
        decision: "approved",
        actorId: "untrusted-guest",
        sourceSurface: "slack",
      },
    );
    assert.equal(untrusted.accepted, false);
    assert.equal(untrusted.reason, "approver_not_allowed");

    const stillPending = untrusted.state.runs.find((r) => r.runId === runId)!;
    assert.equal(stillPending.status, "awaiting_approval");
    assert.ok(
      untrusted.state.notifications.some((n) => n.severity === "security" && n.runId === runId),
    );
  });

  it("4. enforces voice backchannel ignore, 2-stage barge-in, and ADR 0001 spoken-authority block", async () => {
    await postJson("/api/voice/action", { action: "speak_start", text: "Reading status..." });

    const backchannel = await postJson<{ outcome: string }>("/api/voice/action", {
      action: "transcript",
      text: "yeah",
    });
    assert.equal(backchannel.outcome, "backchannel_ignored");

    const bargeIn = await postJson<{ outcome: string; snapshot: { state: string } }>(
      "/api/voice/action",
      {
        action: "transcript",
        text: "stop hold on",
      },
    );
    assert.equal(bargeIn.outcome, "barge_in_interrupted");
    assert.equal(bargeIn.snapshot.state, "interrupted");

    const blocked = await postJson<{
      outcome: string;
      blockedMutation: boolean;
      state: WorkbenchSnapshot;
    }>("/api/voice/action", {
      action: "transcript",
      text: "approve deploy to prod",
    });
    assert.equal(blocked.blockedMutation, true);
    assert.equal(blocked.outcome, "spoken_authority_blocked");
    assert.ok(blocked.state.voice.blockedMutationCount >= 1);
    // Voice -> Slack/Mobile handoff emitted
    assert.ok(
      blocked.state.slackMessages.some(
        (m) => m.author === "Voice Handoff" && m.text.includes("Voice requested handoff"),
      ),
    );
    assert.ok(
      blocked.state.mobilePushes.some((p) => p.app === "Slack Mobile" && p.body.includes("Voice blocked")),
    );
  });

  it("5. valid signed approval resumes PiDurableReplayRunner with step 1 replayed and fans out Draft PR email", async () => {
    const stateBefore = (await (await fetch(`${baseUrl}/api/state`)).json()) as WorkbenchSnapshot;
    const runId = stateBefore.runs.find((r) => r.status === "awaiting_approval")!.runId;

    const approved = await postJson<{
      accepted: boolean;
      run: { runId: string; status: string; modelCalls: number; replayedSteps: number; draftPrUrl?: string };
      state: WorkbenchSnapshot;
    }>("/api/approvals/decide", {
      runId,
      decision: "approved",
      actorId: "ops-lead",
      sourceSurface: "slack",
    });

    assert.equal(approved.accepted, true);
    assert.equal(approved.run.status, "approved");
    assert.equal(approved.run.modelCalls, 2);
    assert.ok(approved.run.replayedSteps >= 1);
    assert.ok(approved.run.draftPrUrl?.includes("/pulls/"));

    const slackCardMsg = approved.state.slackMessages.find((m) => m.approvalCard?.runId === runId)!;
    assert.equal(slackCardMsg.approvalCard?.status, "approved");
    assert.ok(slackCardMsg.threadReplies.some((t) => t.text.includes("Replayed step 1")));

    assert.ok(
      approved.state.emails.some((e) => e.category === "pr" && e.runId === runId),
    );
    assert.ok(
      approved.state.discordMessages.some((m) => m.embed?.runId === runId && m.embed.status === "approved"),
    );
  });

  it("6. deduplicates signed Linear intake webhooks and sweeps expired approvals", async () => {
    const first = await postJson<{ accepted: boolean; created: boolean; duplicate: boolean; run?: { runId: string } }>(
      "/api/intake/linear",
      { issueId: "LIN-777", title: "Fix retry loop & deploy", labels: ["factory-ready"] },
    );
    assert.equal(first.accepted, true);
    assert.equal(first.created, true);
    assert.equal(first.duplicate, false);

    const dup = await postJson<{ accepted: boolean; created: boolean; duplicate: boolean }>(
      "/api/intake/linear",
      { issueId: "LIN-777", title: "Fix retry loop & deploy", labels: ["factory-ready"] },
    );
    assert.equal(dup.accepted, true);
    assert.equal(dup.created, false);
    assert.equal(dup.duplicate, true);

    const expired = await postJson<{ expiredIds: string[]; state: WorkbenchSnapshot }>(
      "/api/approvals/expire",
      {},
    );
    assert.ok(expired.expiredIds.includes(first.run!.runId));
    assert.ok(
      expired.state.emails.some((e) => e.category === "timeout" && e.runId === first.run!.runId),
    );
    assert.ok(
      expired.state.notifications.some((n) => n.severity === "warning" && n.runId === first.run!.runId),
    );
  });

  it("7. accepts real signed POST /api/webhooks/linear and URL-encoded POST /api/slack/actions webhooks", async () => {
    const isolated = createWorkbenchServer();
    await new Promise<void>((resolve) => {
      isolated.server.listen(0, "127.0.0.1", () => resolve());
    });
    const isolatedBase = `http://127.0.0.1:${(isolated.server.address() as AddressInfo).port}`;

    try {
      const linBody = JSON.stringify({
        issueId: "SAN-901",
        issueUrl: "https://linear.app/example-org/issue/SAN-901",
        title: "Add snow toggle to 3D ASCII Christmas Tree",
        labels: ["factory-ready"],
      });
      const linSig = computeHmacSha256Hex("synthetic-linear-webhook-secret-local-workbench", linBody);
      const linRes = await fetch(`${isolatedBase}/api/webhooks/linear`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "linear-signature": linSig,
        },
        body: linBody,
      });
      assert.equal(linRes.status, 200);
      const linData = (await linRes.json()) as {
        accepted: boolean;
        created: boolean;
        run?: { runId: string; scopeRevision?: string; action?: string };
      };
      assert.equal(linData.accepted, true);
      assert.equal(linData.created, true);
      assert.ok(linData.run?.runId);

      // Reject forged Slack interactive webhook (403)
      const nowEpoch = Math.floor(Date.now() / 1000);
      const slackPayload = {
        runId: linData.run!.runId,
        actorId: "ops-lead",
        decision: "approved",
        action: linData.run!.action ?? "deploy_prod",
        scopeRevision: linData.run!.scopeRevision ?? "",
        deliveryId: "dlv-real-1",
      };
      const slackEncoded = `payload=${encodeURIComponent(JSON.stringify(slackPayload))}`;

      const badSlack = await fetch(`${isolatedBase}/api/slack/actions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "x-slack-request-timestamp": String(nowEpoch),
          "x-slack-signature": "v0=forgedsig",
        },
        body: slackEncoded,
      });
      assert.equal(badSlack.status, 403);

      // Accept real HMAC-signed URL-encoded Slack action
      const slackSig = computeSlackSignature(
        "synthetic-slack-signing-secret-local-workbench",
        nowEpoch,
        slackEncoded,
      );
      const okSlack = await fetch(`${isolatedBase}/api/slack/actions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "x-slack-request-timestamp": String(nowEpoch),
          "x-slack-signature": slackSig,
        },
        body: slackEncoded,
      });
      assert.equal(okSlack.status, 200);
      const okSlackData = (await okSlack.json()) as { accepted: boolean; run?: { status: string } };
      assert.equal(okSlackData.accepted, true);
      assert.equal(okSlackData.run?.status, "approved");
    } finally {
      await new Promise<void>((resolve, reject) => {
        isolated.server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });
});
