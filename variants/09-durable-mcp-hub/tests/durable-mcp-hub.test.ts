import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  sha256Hex,
  verifyEd25519AuditEnvelope,
  type SignedAuditEnvelope,
} from "@agent-durable/contracts";
import {
  MCP_PROTOCOL_VERSION,
  McpSessionAuthManager,
  createDurableMcpHub,
  createLambdaMcpHandler,
  createNodeHttpServer,
} from "../src/index.ts";

describe("Variant 09: Durable MCP 2.0 Hub (device auth, skills, Stash files, durable state, Decider, Ed25519 audit)", () => {
  const secretSeed = "hub-ed25519-audit-signing-seed-001";
  const tokenKey = "hub-hmac-session-signing-key-001";
  const ceilingTools = ["skills.*", "files.*", "state.*", "decider.*", "approval.*", "audit.*"];
  const ceilingPrefixes = ["skills://", "files://tenant-a/", "state://tenant-a/"];

  function createFixtureHub(nowRef = { t: 1_000 }) {
    const auth = new McpSessionAuthManager({
      signingKey: tokenKey,
      deviceAuthBaseUrl: "https://hub.example.com",
    });
    const fakeToken = ["Bearer", "secret_provider_token_1234567890"].join(" ");
    const hub = createDurableMcpHub({
      auth,
      auditSigningSeed: secretSeed,
      mcpPolicy: {
        strictToolNames: true,
        pinnedVersions: [MCP_PROTOCOL_VERSION],
        allowedRules: [
          { method: "tools/call", toolGlob: "skills.*" },
          { method: "tools/call", toolGlob: "files.*" },
          { method: "tools/call", toolGlob: "state.*" },
          { method: "tools/call", toolGlob: "decider.*" },
          { method: "tools/call", toolGlob: "approval.*" },
          { method: "tools/call", toolGlob: "audit.*" },
        ],
      },
      skills: [
        {
          id: "durable-review",
          name: "Durable Review",
          description: "Review diffs with strict provenance.",
          content: "# Durable Review\nCheck diff, tests, and hygiene.",
          sha256: sha256Hex("# Durable Review\nCheck diff, tests, and hygiene."),
          upstream: {
            repo: "example/skills",
            path: "skills/durable-review",
            commitSha: "0123456789abcdef0123456789abcdef01234567",
            license: "MIT",
          },
        },
      ],
      initialFiles: {
        "files://tenant-a/ws/notes.md": `line1\nHeader ${fakeToken}\nline3`,
        "files://tenant-b/ws/private.md": "tenant-b secret note",
      },
      nowEpochSeconds: () => nowRef.t,
      decider: async ({ text }) => ({
        mode: "noul",
        answer: !text.includes("unsafe"),
        confidence: text.includes("ambiguous") ? 0.55 : 0.96,
      }),
    });
    return { auth, hub };
  }

  it("attenuates device tokens to browser ∩ ceiling and enforces immediate revocation", async () => {
    const { auth, hub } = createFixtureHub();
    const device = auth.startDeviceAuthorization({
      principalKind: "agent",
      principalId: "claude-cli",
      deviceId: "dev-claude-1",
      requestedTools: ["skills.read", "files.write_artifact", "admin.delete_all"],
      requestedResourcePrefixes: ["skills://", "files://tenant-a/", "files://tenant-b/"],
      nowEpochSeconds: 1_000,
    });
    assert.ok(device.verificationUri.includes(device.userCode));

    const minted = auth.approveDeviceInBrowserSession({
      userCode: device.userCode,
      browserSession: {
        sessionId: "browser-1",
        userId: "operator-1",
        tenantId: "tenant-a",
        allowedTools: ["skills.read", "files.list"],
        allowedResourcePrefixes: ["skills://", "files://tenant-a/"],
      },
      ceilingTools,
      ceilingResourcePrefixes: ceilingPrefixes,
      ceilingVersion: "ceil-v1",
      ttlSeconds: 3600,
      nowEpochSeconds: 1_005,
    });

    assert.deepEqual(minted.claims.allowedTools, ["skills.read"]);
    assert.deepEqual(minted.claims.allowedResourcePrefixes, ["skills://", "files://tenant-a/"]);

    const ok = await hub.handleRpc(
      { id: 1, method: "tools/call", params: { name: "skills.read", arguments: { id: "durable-review" } } },
      minted.sessionToken,
    );
    assert.equal(ok.error, undefined);
    assert.equal((ok.result as { id: string }).id, "durable-review");

    // Denied tool outside attenuated scope
    const denied = await hub.handleRpc(
      { id: 2, method: "tools/call", params: { name: "files.write_artifact", arguments: {} } },
      minted.sessionToken,
    );
    assert.equal(denied.error?.code, -32003);

    // Immediate revocation blocks subsequent calls
    auth.revokeDevice("dev-claude-1");
    const afterRevoke = await hub.handleRpc(
      { id: 3, method: "tools/call", params: { name: "skills.read", arguments: { id: "durable-review" } } },
      minted.sessionToken,
    );
    assert.equal(afterRevoke.error?.code, -32001);
  });

  it("enforces cross-tenant isolation, Stash redaction, and cross-harness >350KB checkpoint handoff", async () => {
    const { auth, hub } = createFixtureHub();
    const browserSession = {
      sessionId: "browser-2",
      userId: "operator-1",
      tenantId: "tenant-a",
      allowedTools: ceilingTools,
      allowedResourcePrefixes: ceilingPrefixes,
    };

    const claudeDev = auth.startDeviceAuthorization({
      principalKind: "agent",
      principalId: "claude",
      deviceId: "dev-claude",
      requestedTools: ceilingTools,
      requestedResourcePrefixes: ceilingPrefixes,
      nowEpochSeconds: 1_000,
    });
    const claudeToken = auth.approveDeviceInBrowserSession({
      userCode: claudeDev.userCode,
      browserSession,
      ceilingTools,
      ceilingResourcePrefixes: ceilingPrefixes,
      ceilingVersion: "ceil-v1",
      ttlSeconds: 3600,
      nowEpochSeconds: 1_001,
    }).sessionToken;

    const piDev = auth.startDeviceAuthorization({
      principalKind: "agent",
      principalId: "pi",
      deviceId: "dev-pi",
      requestedTools: ceilingTools,
      requestedResourcePrefixes: ceilingPrefixes,
      nowEpochSeconds: 1_000,
    });
    const piToken = auth.approveDeviceInBrowserSession({
      userCode: piDev.userCode,
      browserSession,
      ceilingTools,
      ceilingResourcePrefixes: ceilingPrefixes,
      ceilingVersion: "ceil-v1",
      ttlSeconds: 3600,
      nowEpochSeconds: 1_001,
    }).sessionToken;

    // Cross-tenant file read denied
    const crossTenant = await hub.handleRpc(
      { id: 1, method: "resources/read", params: { uri: "files://tenant-b/ws/private.md" } },
      claudeToken,
    );
    assert.equal(crossTenant.error?.code, -32003);

    // Stash preview redacts bearer token
    const stashRead = await hub.handleRpc(
      { id: 2, method: "resources/read", params: { uri: "files://tenant-a/ws/notes.md" } },
      claudeToken,
    );
    const stashText = ((stashRead.result as { contents: Array<{ text: string }> }).contents[0]!.text);
    assert.equal(stashText.includes("secret_provider_token"), false);
    assert.ok(stashText.includes("[REDACTED]"));

    // Claude saves >350KB checkpoint -> auto-offloads gzip -> pi loads exact payload
    const largeText = "durable-handoff-".repeat(25_000);
    const saved = await hub.handleRpc(
      {
        id: 3,
        method: "tools/call",
        params: {
          name: "state.save_checkpoint",
          arguments: { sessionId: "shared-sess", checkpointId: "ckpt-1", payload: { largeText } },
        },
      },
      claudeToken,
    );
    assert.ok((saved.result as { blobOffload?: { uri: string } }).blobOffload?.uri.endsWith(".json.gz"));

    const loaded = await hub.handleRpc(
      {
        id: 4,
        method: "tools/call",
        params: { name: "state.load_checkpoint", arguments: { sessionId: "shared-sess" } },
      },
      piToken,
    );
    assert.equal(
      ((loaded.result as { payload: { largeText: string } }).payload.largeText),
      largeText,
    );
  });

  it("escalates low-confidence Decider gates, parks exact-action approvals, and signs audit envelopes", async () => {
    const { auth, hub } = createFixtureHub();
    const dev = auth.startDeviceAuthorization({
      principalKind: "node",
      principalId: "openshell-node",
      deviceId: "dev-os-1",
      requestedTools: ceilingTools,
      requestedResourcePrefixes: ceilingPrefixes,
      nowEpochSeconds: 1_000,
    });
    const token = auth.approveDeviceInBrowserSession({
      userCode: dev.userCode,
      browserSession: {
        sessionId: "browser-3",
        userId: "operator-1",
        tenantId: "tenant-a",
        allowedTools: ceilingTools,
        allowedResourcePrefixes: ceilingPrefixes,
      },
      ceilingTools,
      ceilingResourcePrefixes: ceilingPrefixes,
      ceilingVersion: "ceil-v1",
      ttlSeconds: 3600,
      nowEpochSeconds: 1_002,
    }).sessionToken;

    const deciderRes = await hub.handleRpc(
      {
        id: 1,
        method: "tools/call",
        params: {
          name: "decider.classify",
          arguments: { text: "ambiguous request", question: { mode: "noul", minConfidence: 0.85 }, highRiskAction: false },
        },
      },
      token,
    );
    assert.equal((deciderRes.result as { gate: { decision: string } }).gate.decision, "escalate_hitl");

    const appr = await hub.handleRpc(
      {
        id: 2,
        method: "tools/call",
        params: {
          name: "approval.request",
          arguments: { sessionId: "s-1", action: "deploy.preview", prompt: "Approve preview?", packet: { rev: "abc" } },
        },
      },
      token,
    );
    assert.equal((appr.result as { status: string }).status, "pending");
    assert.equal((appr.result as { scopeRevision: string }).scopeRevision.length, 24);

    const auditRes = await hub.handleRpc(
      { id: 3, method: "tools/call", params: { name: "audit.list_signed", arguments: {} } },
      token,
    );
    const envelopes = (auditRes.result as { envelopes: SignedAuditEnvelope[] }).envelopes;
    assert.ok(envelopes.length >= 2);
    assert.equal(verifyEd25519AuditEnvelope(envelopes[0]!), true);
    assert.equal(
      verifyEd25519AuditEnvelope({ ...envelopes[0]!, fields: { ...envelopes[0]!.fields, body: "tampered" } }),
      false,
    );
  });

  it("serves Streamable HTTP over Node http.Server and AWS Lambda HTTP v2 handler", async () => {
    const { auth, hub } = createFixtureHub();
    const server = createNodeHttpServer(hub, {
      ceilingTools,
      ceilingResourcePrefixes: ceilingPrefixes,
      ceilingVersion: "ceil-v1",
      nowEpochSeconds: () => 1_000,
      resolveBrowserSession: () => ({
        sessionId: "browser-http",
        userId: "operator-1",
        tenantId: "tenant-a",
        allowedTools: ceilingTools,
        allowedResourcePrefixes: ceilingPrefixes,
      }),
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === "object");
      const base = `http://127.0.0.1:${addr.port}`;

      const codeRes = await fetch(`${base}/oauth/device/code`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          principalKind: "device",
          principalId: "laptop-1",
          deviceId: "dev-http-1",
          requestedTools: ["skills.list"],
          requestedResourcePrefixes: ["skills://"],
        }),
      });
      const codeBody = (await codeRes.json()) as { userCode: string };

      const approveRes = await fetch(`${base}/oauth/device/approve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userCode: codeBody.userCode, ttlSeconds: 600 }),
      });
      const { sessionToken } = (await approveRes.json()) as { sessionToken: string };

      const mcpRes = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${sessionToken}` },
        body: JSON.stringify({ id: 10, method: "tools/call", params: { name: "skills.list", arguments: {} } }),
      });
      const mcpBody = (await mcpRes.json()) as { result: Array<{ id: string }> };
      assert.equal(mcpBody.result[0]?.id, "durable-review");

      // AWS Lambda HTTP v2 adapter shares the exact same hub
      const lambdaHandler = createLambdaMcpHandler(hub);
      const lambdaOut = await lambdaHandler({
        rawPath: "/mcp",
        requestContext: { http: { method: "POST" } },
        headers: { authorization: `Bearer ${sessionToken}` },
        body: JSON.stringify({ id: 11, method: "tools/call", params: { name: "skills.list", arguments: {} } }),
      });
      assert.equal(lambdaOut.statusCode, 200);
      assert.equal((JSON.parse(lambdaOut.body) as { result: Array<{ id: string }> }).result[0]?.id, "durable-review");
      assert.equal(auth.verifySessionToken(sessionToken, 1_001).ok, true);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    }
  });
});
