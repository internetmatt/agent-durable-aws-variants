import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeHmacSha256Hex,
  computeSlackSignature,
  type HarnessTurnContext,
} from "@agent-durable/contracts";
import {
  InMemoryPiDurableStorage,
  PiDurableMemoryStore,
  createAgentCoreMemoryAdapter,
  createConnectorTools,
  createGitHubConnector,
  createLinearConnector,
  createMemoryRecallHook,
  createMemoryTools,
  createProjectoMemoryAdapter,
  createSlackConnector,
  parseSlackInteractiveEnvelope,
  type GatewayFetch,
} from "../src/index.js";

function makeCtx(overrides: Partial<HarnessTurnContext> = {}): HarnessTurnContext {
  return {
    traceId: "trace-mc-1",
    sessionId: "sess-mc-1",
    tenantId: "tenant-alpha",
    turn: 1,
    messages: [{ role: "user", content: "What did we decide about ASCII Christmas tree?" }],
    tokensUsed: 0,
    estimatedCostUsd: 0,
    metadata: {},
    ...overrides,
  };
}

describe("Variant 10: Memory Seam & Slack / GitHub / Linear Connectors", () => {
  it("PiDurableMemoryStore supports remember, tenant-isolated recall, forget, hook, and tools", async () => {
    const storage = new InMemoryPiDurableStorage();
    const memory = new PiDurableMemoryStore(storage);

    const saved = await memory.remember({
      tenantId: "tenant-alpha",
      namespace: "exhibits",
      text: "ASCII Christmas tree lives in example-org/sandbox-exhibit with draft-only PRs.",
      tags: ["christmas", "tree"],
    });
    await memory.remember({
      tenantId: "tenant-beta",
      namespace: "exhibits",
      text: "Secret beta tenant note about Christmas tree.",
    });

    const recalled = await memory.recall({
      tenantId: "tenant-alpha",
      query: "ASCII Christmas tree",
      limit: 5,
    });
    assert.equal(recalled.length, 1);
    assert.equal(recalled[0]?.id, saved.id);

    const hook = createMemoryRecallHook(memory, { namespace: "exhibits" });
    const ctx = makeCtx();
    await hook.beforeModel!(ctx);
    assert.equal(ctx.messages[0]?.role, "system");
    assert.match(ctx.messages[0]?.content ?? "", /example-org\/sandbox-exhibit/);

    const tools = createMemoryTools(memory, { tenantId: "tenant-alpha", namespace: "exhibits" });
    assert.equal(tools.toolSpecs.length, 2);
    const toolRecall = (await tools.harnessTools.memory_recall!({ query: "sandbox-exhibit" }, ctx)) as unknown[];
    assert.equal(toolRecall.length, 1);

    const forgotten = await memory.forget(saved.id, "tenant-alpha");
    assert.equal(forgotten, true);
    const afterForget = await memory.recall({ tenantId: "tenant-alpha", query: "ASCII Christmas tree" });
    assert.equal(afterForget.length, 0);
  });

  it("Projecto unified memory and AgentCore Memory adapters speak AgentMemoryPort", async () => {
    const calls: string[] = [];
    const fetchImpl: GatewayFetch = async (url, init) => {
      calls.push(`${init?.method}:${url}`);
      if (url.endsWith("/remember")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: "mem-proj-1",
            tenantId: "t1",
            namespace: "ops",
            text: "remembered",
            createdAt: "2026-12-23T00:00:00Z",
          }),
          text: async () => "",
        };
      }
      if (url.endsWith("/search")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            entries: [
              {
                id: "mem-proj-1",
                tenantId: "t1",
                namespace: "ops",
                text: "remembered",
                createdAt: "2026-12-23T00:00:00Z",
              },
            ],
          }),
          text: async () => "",
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => "" };
    };

    const projectoMem = createProjectoMemoryAdapter({
      baseUrl: "http://127.0.0.1:4999",
      token: "tok",
      fetchImpl,
    });
    const entry = await projectoMem.remember({ tenantId: "t1", text: "remembered" });
    assert.equal(entry.id, "mem-proj-1");
    assert.equal((await projectoMem.recall({ tenantId: "t1", query: "rem" })).length, 1);
    assert.equal(await projectoMem.forget("mem-proj-1", "t1"), true);
    assert.equal(calls.length, 3);

    const agentCoreMem = createAgentCoreMemoryAdapter({
      invokeMemory: async (op, payload) => {
        if (op === "remember") return { ...payload, id: "ac-mem-1", createdAt: "2026-12-23T00:00:00Z" };
        if (op === "recall") return [{ id: "ac-mem-1", tenantId: "t1", namespace: "ops", text: "hi", createdAt: "2026-12-23T00:00:00Z" }];
        return { deleted: true };
      },
    });
    assert.equal((await agentCoreMem.remember({ tenantId: "t1", text: "hi" })).id, "ac-mem-1");
    assert.equal((await agentCoreMem.recall({ tenantId: "t1", query: "hi" })).length, 1);
    assert.equal(await agentCoreMem.forget("ac-mem-1", "t1"), true);
  });

  it("Slack connector posts Block Kit cards and verifies signed interactive actions + allowlist", async () => {
    let postedBody: Record<string, unknown> = {};
    let resumedRunId = "";
    const slack = createSlackConnector({
      botToken: "fake-slack-bot-token",
      signingSecret: "slack-sec",
      approverAllowlist: ["U_OPERATOR"],
      defaultChannel: "C_APPROVALS",
      fetchImpl: async (_url, init) => {
        postedBody = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, ts: "1734999999.000100" }),
          text: async () => "",
        };
      },
    });

    const card = await slack.postApprovalCard({
      runId: "run-99",
      traceId: "trace-99",
      action: "deploy_prod",
      prompt: "Ship ASCII Christmas tree",
      scopeRevision: "rev-99",
      nowEpochSeconds: 1_700_000_000,
    });
    assert.equal(card.ok, true);
    assert.ok(Array.isArray(postedBody.blocks));

    const actionPayload = {
      runId: "run-99",
      actorId: "U_OPERATOR",
      decision: "approved" as const,
      action: "deploy_prod",
      scopeRevision: card.scopeRevision,
      deliveryId: "dlv-1",
    };
    const encoded = `payload=${encodeURIComponent(JSON.stringify(actionPayload))}`;

    // Forged signature rejected
    const forged = await slack.verifyAndHandleInteractiveAction({
      rawBody: encoded,
      timestampSeconds: 1_700_000_010,
      signatureHeader: "v0=badbad",
      nowEpochSeconds: 1_700_000_010,
    });
    assert.equal(forged.accepted, false);
    assert.equal(forged.reason, "invalid_signature");

    // Non-allowlisted sandbox member rejected
    const memberPayload = { ...actionPayload, actorId: "U_SANDBOX_MEMBER" };
    const memberBody = JSON.stringify(memberPayload);
    const memberSig = computeSlackSignature("slack-sec", 1_700_000_010, memberBody);
    const memberRes = await slack.verifyAndHandleInteractiveAction({
      rawBody: memberBody,
      timestampSeconds: 1_700_000_010,
      signatureHeader: memberSig,
      nowEpochSeconds: 1_700_000_010,
    });
    assert.equal(memberRes.accepted, false);
    assert.equal(memberRes.reason, "approver_not_allowed");

    // Valid operator signature accepted & resumes callback
    const validSig = computeSlackSignature("slack-sec", 1_700_000_020, encoded);
    const okRes = await slack.verifyAndHandleInteractiveAction({
      rawBody: encoded,
      timestampSeconds: 1_700_000_020,
      signatureHeader: validSig,
      nowEpochSeconds: 1_700_000_020,
      onApprovedCallback: (runId) => {
        resumedRunId = runId;
      },
    });
    assert.equal(okRes.accepted, true);
    assert.equal(okRes.shouldTriggerWork, true);
    assert.equal(resumedRunId, "run-99");
  });

  it("GitHub connector is draft-only with zero merge methods, and Linear connector handles GraphQL + webhooks", async () => {
    let createdPrBody: Record<string, unknown> = {};
    const github = createGitHubConnector({
      token: "fake-github-token",
      ownerRepo: "example-org/sandbox-exhibit",
      fetchImpl: async (url, init) => {
        if (init?.method === "GET") {
          return {
            ok: true,
            status: 200,
            json: async () => [],
            text: async () => "",
          };
        }
        if (url.endsWith("/pulls")) {
          createdPrBody = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
          return {
            ok: true,
            status: 201,
            json: async () => ({ number: 12, html_url: "https://github.com/example-org/sandbox-exhibit/pull/12" }),
            text: async () => "",
          };
        }
        return {
          ok: true,
          status: 201,
          json: async () => ({ id: 99, html_url: "https://github.com/example-org/sandbox-exhibit/issues/1#c99" }),
          text: async () => "",
        };
      },
    });

    assert.equal("mergePr" in (github as unknown as Record<string, unknown>), false);
    assert.equal(await github.findExistingPrByBranch("iggy/trace-1"), null);
    const pr = await github.openDraftPr({
      branch: "iggy/trace-1",
      title: "Add snow toggle to ASCII tree",
      body: "Draft PR only",
    });
    assert.equal(pr.draft, true);
    assert.equal(createdPrBody.draft, true);
    assert.equal((await github.commentOnIssue(1, "linked")).id, 99);

    const postedComments: string[] = [];
    const linear = createLinearConnector({
      apiKey: "lin-test",
      webhookSecret: "lin-wh-sec",
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init?.body ?? "{}") as { query: string; variables: Record<string, unknown> };
        if (body.query.includes("GetIssue")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: {
                issue: {
                  id: "uuid-1",
                  identifier: "SAN-42",
                  title: "Snow toggle",
                  url: "https://linear.app/example-org/issue/SAN-42",
                  labels: { nodes: [{ name: "factory-ready" }] },
                },
              },
            }),
            text: async () => "",
          };
        }
        postedComments.push(String(body.variables.body));
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: { commentCreate: { success: true, comment: { id: "c-1" } } } }),
          text: async () => "",
        };
      },
    });

    const issue = await linear.getIssue("SAN-42");
    assert.equal(issue?.identifier, "SAN-42");
    assert.deepEqual(issue?.labels, ["factory-ready"]);

    const rawWebhook = JSON.stringify({
      issueId: "SAN-42",
      issueUrl: "https://linear.app/example-org/issue/SAN-42",
      title: "Snow toggle",
      labels: ["factory-ready"],
    });
    const sig = computeHmacSha256Hex("lin-wh-sec", rawWebhook);
    const first = await linear.handleSignedWebhook({
      rawBody: rawWebhook,
      signatureHeader: sig,
      createRun: async ({ source }) => ({
        runId: "run-lin-1",
        traceId: "trace-lin-1",
        status: "awaiting_approval",
        source,
        slackApprovalUrl: "https://slack.example.test/run-lin-1",
      }),
    });
    assert.equal(first.accepted, true);
    assert.equal(first.created, true);
    assert.equal(postedComments.length, 1);

    const dup = await linear.handleSignedWebhook({
      rawBody: rawWebhook,
      signatureHeader: sig,
      createRun: async ({ source }) => ({
        runId: "run-lin-2",
        traceId: "trace-lin-2",
        status: "awaiting_approval",
        source,
        slackApprovalUrl: "https://slack.example.test/run-lin-2",
      }),
    });
    assert.equal(dup.duplicate, true);
    assert.equal(postedComments.length, 1);

    const bundle = createConnectorTools({ github, linear });
    assert.equal(bundle.toolSpecs.length, 3);
    assert.ok(bundle.harnessTools.github_open_draft_pr);
    assert.ok(bundle.harnessTools.linear_get_issue);
  });

  it("GitHub prepareDraftBranch creates branch + commits study file, Slack envelope extracts response_url, and Linear ignores non-Issue webhooks after HMAC check", async () => {
    const requests: Array<{ method: string; url: string; body?: string }> = [];
    const github = createGitHubConnector({
      token: "fake-github-pat",
      ownerRepo: "example-org/sandbox-exhibit",
      fetchImpl: async (url, init) => {
        const method = init?.method ?? "GET";
        requests.push({ method, url, body: init?.body });
        if (method === "GET" && url.endsWith("/git/ref/heads/iggy/trace-tree-1")) {
          return { ok: false, status: 404, json: async () => ({}), text: async () => "Not Found" };
        }
        if (method === "GET" && url.endsWith("/git/ref/heads/main")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ object: { sha: "base-sha-111" } }),
            text: async () => "",
          };
        }
        if (method === "POST" && url.endsWith("/git/refs")) {
          return {
            ok: true,
            status: 201,
            json: async () => ({ ref: "refs/heads/iggy/trace-tree-1" }),
            text: async () => "",
          };
        }
        if (method === "GET" && url.includes("/contents/studies/christmas-tree/index.html")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              sha: "blob-sha-222",
              content: Buffer.from("<html><body>3D ASCII Tree</body></html>\n", "utf8").toString("base64"),
              encoding: "base64",
            }),
            text: async () => "",
          };
        }
        if (method === "PUT" && url.includes("/contents/studies/christmas-tree/index.html")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ commit: { sha: "commit-sha-333" } }),
            text: async () => "",
          };
        }
        throw new Error(`Unexpected request: ${method} ${url}`);
      },
    });

    const prepared = await github.prepareDraftBranch({
      branch: "iggy/trace-tree-1",
      base: "main",
      filePath: "studies/christmas-tree/index.html",
      commitMessage: "chore(factory): annotate trace",
      transformContent: (html) => html.replace("</html>", "<!-- trace-tree-1 -->\n</html>"),
    });
    assert.equal(prepared.createdBranch, true);
    assert.equal(prepared.commitSha, "commit-sha-333");
    assert.ok(requests.some((r) => r.method === "PUT" && r.url.includes("studies/christmas-tree/index.html")));

    const blockKitRaw = `payload=${encodeURIComponent(
      JSON.stringify({
        type: "block_actions",
        user: { id: "U_SANDBOX_MEMBER", username: "sandbox-member" },
        channel: { id: "C_APPROVALS" },
        message: { ts: "1735000000.000200" },
        response_url: "https://hooks.slack.com/actions/T1/B1/sig1",
        actions: [
          {
            action_id: "approve_action",
            value: JSON.stringify({
              runId: "run-7",
              action: "deploy_prod",
              scopeRevision: "rev-abc",
              decision: "approved",
            }),
          },
        ],
      }),
    )}`;
    const envelope = parseSlackInteractiveEnvelope(blockKitRaw);
    assert.equal(envelope.payload.actorId, "U_SANDBOX_MEMBER");
    assert.equal(envelope.payload.runId, "run-7");
    assert.equal(envelope.responseUrl, "https://hooks.slack.com/actions/T1/B1/sig1");
    assert.equal(envelope.channelId, "C_APPROVALS");
    assert.equal(envelope.messageTs, "1735000000.000200");

    const linear = createLinearConnector({
      apiKey: "lin-test",
      webhookSecret: "lin-wh-sec",
    });
    const commentEvent = JSON.stringify({
      type: "Comment",
      action: "create",
      data: { id: "c-1", body: "ignored" },
    });
    const badSigComment = await linear.handleSignedWebhook({
      rawBody: commentEvent,
      signatureHeader: "bad-sig",
      createRun: async () => {
        throw new Error("must not run");
      },
    });
    assert.equal(badSigComment.accepted, false);
    assert.equal(badSigComment.reason, "invalid_signature");

    const goodSigComment = await linear.handleSignedWebhook({
      rawBody: commentEvent,
      signatureHeader: computeHmacSha256Hex("lin-wh-sec", commentEvent),
      createRun: async () => {
        throw new Error("must not run");
      },
    });
    assert.equal(goodSigComment.accepted, true);
    assert.equal(goodSigComment.created, false);
    assert.equal(goodSigComment.reason, "ignored_non_issue_event");
  });
});
