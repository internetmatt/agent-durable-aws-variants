import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { computeHmacSha256Hex, computeSlackSignature } from "@agent-durable/contracts";
import {
  createGitHubConnector,
  createLinearConnector,
  createSlackConnector,
} from "@agent-durable/variant-10-pi-agent-durable-bridge";
import { SyntheticWorkbenchEngine, type WorkbenchSnapshot } from "../src/engine.js";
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

  it("8. runs two-user Operator vs Sandbox non-operator verification on example-org/sandbox-exhibit (ADR 0001)", async () => {
    const slackApiPosts: Array<Record<string, unknown>> = [];
    const linearComments: Array<{ issueId: string; body: string }> = [];
    const githubOps: string[] = [];

    const env: NodeJS.ProcessEnv = {
      GITHUB_OWNER_REPO: "example-org/sandbox-exhibit",
      GITHUB_BASE_BRANCH: "main",
      GITHUB_TARGET_FILE: "studies/christmas-tree/index.html",
      SLACK_CHANNEL_ID: "C_SANDBOX_APPROVALS",
      SLACK_SIGNING_SECRET: "live-slack-secret-test",
      SLACK_APPROVER_ALLOWLIST: "U_OPERATOR_ALICE",
      LINEAR_WEBHOOK_SECRET: "live-linear-secret-test",
      LINEAR_TRIGGER_LABEL: "factory-ready",
    };

    const slackConnector = createSlackConnector({
      botToken: "fake-xoxb",
      signingSecret: env.SLACK_SIGNING_SECRET!,
      approverAllowlist: ["U_OPERATOR_ALICE"],
      defaultChannel: env.SLACK_CHANNEL_ID!,
      fetchImpl: async (_url, init) => {
        slackApiPosts.push(JSON.parse(init?.body ?? "{}") as Record<string, unknown>);
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, ts: "1735001111.000100" }),
          text: async () => "",
        };
      },
    });

    const linearConnector = createLinearConnector({
      apiKey: "fake-lin-key",
      webhookSecret: env.LINEAR_WEBHOOK_SECRET!,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init?.body ?? "{}") as { variables: { issueId: string; body: string } };
        linearComments.push(body.variables);
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: { commentCreate: { success: true, comment: { id: "c-live-1" } } } }),
          text: async () => "",
        };
      },
    });

    const githubConnector = createGitHubConnector({
      token: "fake-draft-pat",
      ownerRepo: "example-org/sandbox-exhibit",
      fetchImpl: async (url, init) => {
        const method = init?.method ?? "GET";
        githubOps.push(`${method}:${url}`);
        if (method === "GET" && url.includes("/pulls?")) {
          return { ok: true, status: 200, json: async () => [], text: async () => "" };
        }
        if (method === "GET" && url.includes("/git/ref/heads/iggy/")) {
          return { ok: false, status: 404, json: async () => ({}), text: async () => "Not Found" };
        }
        if (method === "GET" && url.endsWith("/git/ref/heads/main")) {
          return { ok: true, status: 200, json: async () => ({ object: { sha: "sha-main-1111111" } }), text: async () => "" };
        }
        if (method === "POST" && url.endsWith("/git/refs")) {
          return { ok: true, status: 201, json: async () => ({ ref: "refs/heads/iggy/branch" }), text: async () => "" };
        }
        if (method === "GET" && url.includes("/contents/studies/christmas-tree/index.html")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              sha: "tree-blob-sha",
              content: Buffer.from("<html><body>Christmas Tree</body></html>\n", "utf8").toString("base64"),
            }),
            text: async () => "",
          };
        }
        if (method === "PUT" && url.includes("/contents/studies/christmas-tree/index.html")) {
          return { ok: true, status: 200, json: async () => ({ commit: { sha: "tree-commit-sha" } }), text: async () => "" };
        }
        if (method === "POST" && url.endsWith("/pulls")) {
          const parsed = JSON.parse(init?.body ?? "{}") as { draft?: boolean };
          assert.equal(parsed.draft, true, "GitHub PR must strictly be draft-only");
          return {
            ok: true,
            status: 201,
            json: async () => ({ number: 42, html_url: "https://github.com/example-org/sandbox-exhibit/pull/42" }),
            text: async () => "",
          };
        }
        throw new Error(`Unexpected GitHub call: ${method} ${url}`);
      },
    });

    const liveEngine = new SyntheticWorkbenchEngine({
      env,
      slackConnector,
      linearConnector,
      githubConnector,
    });
    const live = createWorkbenchServer({ engine: liveEngine });
    await new Promise<void>((resolve) => {
      live.server.listen(0, "127.0.0.1", () => resolve());
    });
    const liveBase = `http://127.0.0.1:${(live.server.address() as AddressInfo).port}`;

    try {
      // Health check reports live target + connectors without secrets
      const healthRes = await fetch(`${liveBase}/health`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as {
        targetRepo: { ownerRepo: string; filePath: string };
        connectors: { slack: { mode: string }; linear: { mode: string }; github: { mode: string; draftOnly: boolean } };
      };
      assert.equal(health.targetRepo.ownerRepo, "example-org/sandbox-exhibit");
      assert.equal(health.targetRepo.filePath, "studies/christmas-tree/index.html");
      assert.equal(health.connectors.slack.mode, "live");
      assert.equal(health.connectors.linear.mode, "live");
      assert.equal(health.connectors.github.mode, "live");
      assert.equal(health.connectors.github.draftOnly, true);

      // 1. Validly signed Linear webhook WITHOUT factory-ready label returns 200 (ignored, doesn't disable webhook)
      const nonMatchingLinear = JSON.stringify({
        type: "Issue",
        action: "create",
        url: "https://linear.app/example-org/issue/SAN-100",
        data: {
          id: "uuid-san-100",
          identifier: "SAN-100",
          title: "Christmas tree snow tweak",
          labels: [{ name: "triage" }],
        },
      });
      const ignoredRes = await fetch(`${liveBase}/api/webhooks/linear`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "linear-signature": computeHmacSha256Hex(env.LINEAR_WEBHOOK_SECRET!, nonMatchingLinear),
        },
        body: nonMatchingLinear,
      });
      assert.equal(ignoredRes.status, 200);
      const ignoredData = (await ignoredRes.json()) as { created: boolean; reason?: string };
      assert.equal(ignoredData.created, false);
      assert.equal(ignoredData.reason, "trigger_label_absent");

      // 2. Real Linear factory-ready webhook creates suspended run + comments on Linear + posts Slack Block Kit card
      const readyLinear = JSON.stringify({
        type: "Issue",
        action: "update",
        url: "https://linear.app/example-org/issue/SAN-100/christmas-tree-snow-tweak",
        data: {
          id: "uuid-san-100",
          identifier: "SAN-100",
          title: "Add factory trace stamp to Christmas Tree study",
          labels: [{ name: "factory-ready" }],
        },
      });
      const readyRes = await fetch(`${liveBase}/api/webhooks/linear`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "linear-signature": computeHmacSha256Hex(env.LINEAR_WEBHOOK_SECRET!, readyLinear),
        },
        body: readyLinear,
      });
      assert.equal(readyRes.status, 200);
      const readyData = (await readyRes.json()) as {
        accepted: boolean;
        created: boolean;
        run?: { runId: string; scopeRevision?: string; action?: string; status: string };
      };
      assert.equal(readyData.accepted, true);
      assert.equal(readyData.created, true);
      assert.equal(readyData.run?.status, "awaiting_approval");
      assert.equal(linearComments.length, 1);
      assert.equal(linearComments[0]?.issueId, "uuid-san-100");
      assert.ok(slackApiPosts.some((p) => Array.isArray(p.blocks)));

      // 3. Voice prepares / attempts mutation -> blocked fail-closed (ADR 0001), posts Slack handoff
      const voiceRes = await fetch(`${liveBase}/api/voice/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "transcript", text: "approve deploy christmas tree" }),
      });
      assert.equal(voiceRes.status, 200);
      const voiceData = (await voiceRes.json()) as { blockedMutation?: boolean; outcome?: string };
      assert.equal(voiceData.blockedMutation, true);
      assert.equal(voiceData.outcome, "spoken_authority_blocked");

      // 4. User 2 (Sandbox non-operator member) taps Approve in Slack -> ephemeral denial, run stays suspended!
      const nowEpoch = Math.floor(Date.now() / 1000);
      const buttonValue = JSON.stringify({
        runId: readyData.run!.runId,
        action: readyData.run!.action ?? "deploy_prod",
        scopeRevision: readyData.run!.scopeRevision ?? "",
        decision: "approved",
      });
      const memberSlackBody = `payload=${encodeURIComponent(
        JSON.stringify({
          type: "block_actions",
          user: { id: "U_SANDBOX_MEMBER", username: "sandbox-member" },
          channel: { id: "C_SANDBOX_APPROVALS" },
          message: { ts: "1735001111.000100" },
          response_url: "https://hooks.slack.com/actions/T/B/member",
          actions: [{ action_id: "approve_action", value: buttonValue }],
        }),
      )}`;
      const memberSlackRes = await fetch(`${liveBase}/api/slack/actions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "x-slack-request-timestamp": String(nowEpoch),
          "x-slack-signature": computeSlackSignature(env.SLACK_SIGNING_SECRET!, nowEpoch, memberSlackBody),
        },
        body: memberSlackBody,
      });
      assert.equal(memberSlackRes.status, 200);
      const memberAck = (await memberSlackRes.json()) as { response_type?: string; text?: string };
      assert.equal(memberAck.response_type, "ephemeral");
      assert.match(memberAck.text ?? "", /approver_not_allowed/);

      const midState = (await (await fetch(`${liveBase}/api/state`)).json()) as WorkbenchSnapshot;
      assert.equal(midState.runs.find((r) => r.runId === readyData.run!.runId)?.status, "awaiting_approval");

      // 5. User 1 (Operator) taps Approve in Slack -> immediate ACK + background resume opens Draft PR + links Linear + replies in Slack thread
      const opSlackBody = `payload=${encodeURIComponent(
        JSON.stringify({
          type: "block_actions",
          user: { id: "U_OPERATOR_ALICE", username: "alice" },
          channel: { id: "C_SANDBOX_APPROVALS" },
          message: { ts: "1735001111.000100" },
          response_url: "https://hooks.slack.com/actions/T/B/op",
          actions: [{ action_id: "approve_action", value: buttonValue }],
        }),
      )}`;
      const opSlackRes = await fetch(`${liveBase}/api/slack/actions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "x-slack-request-timestamp": String(nowEpoch + 1),
          "x-slack-signature": computeSlackSignature(env.SLACK_SIGNING_SECRET!, nowEpoch + 1, opSlackBody),
        },
        body: opSlackBody,
      });
      assert.equal(opSlackRes.status, 200);
      const opAck = (await opSlackRes.json()) as { response_type?: string; text?: string };
      assert.equal(opAck.response_type, "ephemeral");
      assert.match(opAck.text ?? "", /Approved/);

      // Wait briefly for async resume to finish Draft PR + Linear linkback + Slack thread reply
      let finalRun: WorkbenchSnapshot["runs"][number] | undefined;
      for (let i = 0; i < 30; i += 1) {
        const snap = (await (await fetch(`${liveBase}/api/state`)).json()) as WorkbenchSnapshot;
        finalRun = snap.runs.find((r) => r.runId === readyData.run!.runId);
        if (finalRun?.status === "approved" && finalRun.draftPrUrl) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(finalRun?.status, "approved");
      assert.equal(finalRun?.draftPrUrl, "https://github.com/example-org/sandbox-exhibit/pull/42");
      assert.ok(finalRun!.replayedSteps >= 1);
      assert.equal(githubOps.some((op) => op.includes("/merge")), false, "Zero automated merge invariant");
      assert.equal(linearComments.length, 2, "Initial intake comment + Draft PR linkback comment");
      assert.match(linearComments[1]!.body, /https:\/\/github\.com\/example-org\/sandbox-exhibit\/pull\/42/);
      assert.ok(slackApiPosts.some((p) => String(p.text ?? "").includes("pull/42") && p.thread_ts === "1735001111.000100"));
    } finally {
      await new Promise<void>((resolve, reject) => {
        live.server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("9. disables synthetic /api/approvals/decide and redacts approverAllowlist in live connector mode", async () => {
    let githubCalls = 0;
    const env: NodeJS.ProcessEnv = {
      GITHUB_OWNER_REPO: "example-org/sandbox-exhibit",
      SLACK_APPROVER_ALLOWLIST: "U_REAL_OPERATOR",
      SLACK_SIGNING_SECRET: "live-slack-secret-test-9",
    };
    const githubConnector = createGitHubConnector({
      token: "fake-pat",
      ownerRepo: "example-org/sandbox-exhibit",
      fetchImpl: async () => {
        githubCalls += 1;
        throw new Error("should_not_be_called");
      },
    });
    const liveEngine = new SyntheticWorkbenchEngine({ env, githubConnector });
    const live = createWorkbenchServer({ engine: liveEngine });
    await new Promise<void>((resolve) => {
      live.server.listen(0, "127.0.0.1", () => resolve());
    });
    const liveBase = `http://127.0.0.1:${(live.server.address() as AddressInfo).port}`;

    try {
      const started = await liveEngine.startRun({
        prompt: "Deploy release to prod",
        sourceSurface: "slack",
        requireApproval: true,
      });
      const stateRes = (await (await fetch(`${liveBase}/api/state`)).json()) as WorkbenchSnapshot;
      assert.deepEqual(stateRes.approverAllowlist, [], "Live mode must not expose operator IDs via /api/state");

      const decideRes = await fetch(`${liveBase}/api/approvals/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          runId: started.runId,
          decision: "approved",
          actorId: "U_REAL_OPERATOR",
          sourceSurface: "slack",
        }),
      });
      assert.equal(decideRes.status, 403);
      const decideBody = (await decideRes.json()) as { accepted: boolean; reason?: string };
      assert.equal(decideBody.accepted, false);
      assert.equal(decideBody.reason, "synthetic_approval_disabled_in_live_mode");
      assert.equal(githubCalls, 0);

      const afterState = (await (await fetch(`${liveBase}/api/state`)).json()) as WorkbenchSnapshot;
      assert.equal(afterState.runs.find((r) => r.runId === started.runId)?.status, "awaiting_approval");
    } finally {
      await new Promise<void>((resolve, reject) => {
        live.server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("10. fails run and reports connector error when live GitHub PR creation fails (never fabricates a PR URL)", async () => {
    const linearComments: Array<{ issueId: string; body: string }> = [];
    const env: NodeJS.ProcessEnv = {
      GITHUB_OWNER_REPO: "example-org/sandbox-exhibit",
      GITHUB_BASE_BRANCH: "main",
      GITHUB_TARGET_FILE: "studies/christmas-tree/index.html",
      SLACK_CHANNEL_ID: "C_SANDBOX_APPROVALS",
      SLACK_SIGNING_SECRET: "live-slack-secret-test-10",
      SLACK_APPROVER_ALLOWLIST: "U_OPERATOR_ALICE",
      LINEAR_WEBHOOK_SECRET: "live-linear-secret-test-10",
      LINEAR_TRIGGER_LABEL: "factory-ready",
    };

    const slackConnector = createSlackConnector({
      botToken: "fake-xoxb",
      signingSecret: env.SLACK_SIGNING_SECRET!,
      approverAllowlist: ["U_OPERATOR_ALICE"],
      defaultChannel: env.SLACK_CHANNEL_ID!,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, ts: "1735002222.000100" }), text: async () => "" }),
    });
    const linearConnector = createLinearConnector({
      apiKey: "fake-lin-key",
      webhookSecret: env.LINEAR_WEBHOOK_SECRET!,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init?.body ?? "{}") as { variables: { issueId: string; body: string } };
        linearComments.push(body.variables);
        return { ok: true, status: 200, json: async () => ({ data: { commentCreate: { success: true, comment: { id: "c-10" } } } }), text: async () => "" };
      },
    });
    const githubConnector = createGitHubConnector({
      token: "fake-readonly-pat",
      ownerRepo: "example-org/sandbox-exhibit",
      fetchImpl: async (url, init) => {
        const method = init?.method ?? "GET";
        if (method === "GET" && url.includes("/pulls?")) {
          return { ok: true, status: 200, json: async () => [], text: async () => "" };
        }
        return { ok: false, status: 403, json: async () => ({ message: "Resource not accessible by personal access token" }), text: async () => "Resource not accessible" };
      },
    });

    const liveEngine = new SyntheticWorkbenchEngine({
      env,
      slackConnector,
      linearConnector,
      githubConnector,
    });
    const live = createWorkbenchServer({ engine: liveEngine });
    await new Promise<void>((resolve) => {
      live.server.listen(0, "127.0.0.1", () => resolve());
    });
    const liveBase = `http://127.0.0.1:${(live.server.address() as AddressInfo).port}`;

    try {
      const readyLinear = JSON.stringify({
        type: "Issue",
        action: "update",
        url: "https://linear.app/example-org/issue/SAN-200",
        data: { id: "uuid-san-200", identifier: "SAN-200", title: "Trigger failing live GH PR", labels: [{ name: "factory-ready" }] },
      });
      const readyRes = await fetch(`${liveBase}/api/webhooks/linear`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "linear-signature": computeHmacSha256Hex(env.LINEAR_WEBHOOK_SECRET!, readyLinear),
        },
        body: readyLinear,
      });
      const readyData = (await readyRes.json()) as { run?: { runId: string; scopeRevision?: string; action?: string } };
      const nowEpoch = Math.floor(Date.now() / 1000);
      const opSlackBody = `payload=${encodeURIComponent(
        JSON.stringify({
          type: "block_actions",
          user: { id: "U_OPERATOR_ALICE", username: "alice" },
          channel: { id: "C_SANDBOX_APPROVALS" },
          message: { ts: "1735002222.000100" },
          response_url: "https://hooks.slack.com/actions/T/B/op10",
          actions: [
            {
              action_id: "approve_action",
              value: JSON.stringify({
                runId: readyData.run!.runId,
                action: readyData.run!.action ?? "deploy_prod",
                scopeRevision: readyData.run!.scopeRevision ?? "",
                decision: "approved",
              }),
            },
          ],
        }),
      )}`;
      await fetch(`${liveBase}/api/slack/actions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "x-slack-request-timestamp": String(nowEpoch),
          "x-slack-signature": computeSlackSignature(env.SLACK_SIGNING_SECRET!, nowEpoch, opSlackBody),
        },
        body: opSlackBody,
      });

      let finalSnap: WorkbenchSnapshot | undefined;
      let finalRun: WorkbenchSnapshot["runs"][number] | undefined;
      for (let i = 0; i < 30; i += 1) {
        finalSnap = (await (await fetch(`${liveBase}/api/state`)).json()) as WorkbenchSnapshot;
        finalRun = finalSnap.runs.find((r) => r.runId === readyData.run!.runId);
        if (finalRun?.status === "failed") break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(finalRun?.status, "failed");
      assert.equal(finalRun?.draftPrUrl, undefined, "Must never fabricate a synthetic PR URL on live GitHub failure");
      assert.equal(linearComments.length, 1, "Must NOT post Draft PR linkback comment to Linear when GitHub failed");
      assert.ok(finalSnap?.slackMessages.some((m) => m.channel === "ops-alerts" && m.text.includes("github error")));
      assert.equal(finalSnap?.emails.some((e) => e.category === "pr" && e.runId === readyData.run!.runId), false);
    } finally {
      await new Promise<void>((resolve, reject) => {
        live.server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });
});
