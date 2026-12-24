import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import {
  SITE_DESCRIPTOR_SCHEMA,
  SlackApprovalGateway,
  computeSlackSignature,
  createPublicGuideIntervention,
  isLoopbackHostname,
  openPayloadAtRest,
  sanitizeSiteNavigationPath,
  sealPayloadAtRest,
  validateSafeEndpointUrl,
  validateSiteDescriptor,
  type HarnessTurnContext,
} from "../src/index.js";

function makeCtx(): HarnessTurnContext {
  return {
    traceId: "trace-sd-1",
    sessionId: "sess-sd-1",
    tenantId: "tenant-sd",
    turn: 1,
    messages: [],
    tokensUsed: 0,
    estimatedCostUsd: 0,
    metadata: {},
  };
}

describe("site.descriptor.v1, safe URL validator, and PublicGuide guard", () => {
  it("identifies loopback hostnames strictly", () => {
    assert.equal(isLoopbackHostname("127.0.0.1"), true);
    assert.equal(isLoopbackHostname("localhost"), true);
    assert.equal(isLoopbackHostname("::1"), true);
    assert.equal(isLoopbackHostname("[::1]"), true);
    assert.equal(isLoopbackHostname("docs.localhost"), true);
    assert.equal(isLoopbackHostname("example.com"), false);
    assert.equal(isLoopbackHostname("notlocalhost.example"), false);
  });

  it("validateSafeEndpointUrl rejects creds, non-http(s), traversal, encoded separators, plaintext, and forbidden paths", () => {
    assert.equal(validateSafeEndpointUrl("").ok, false);
    assert.equal(validateSafeEndpointUrl("javascript:alert(1)").ok, false);
    assert.equal(validateSafeEndpointUrl("file:///etc/passwd").ok, false);
    assert.equal(validateSafeEndpointUrl("https://user:pass@example.com/api").ok, false);
    assert.equal(validateSafeEndpointUrl("https://example.com/a/../secret").ok, false);
    assert.equal(validateSafeEndpointUrl("https://example.com/a%2fb").ok, false);
    assert.equal(validateSafeEndpointUrl("https://example.com/a%5cb").ok, false);
    assert.equal(validateSafeEndpointUrl("https://example.com/a%252fb").ok, false);
    assert.equal(validateSafeEndpointUrl("https://example.com/a%255cb").ok, false);
    assert.equal(validateSafeEndpointUrl("http://example.com/api", { requireHttps: true }).ok, false);
    assert.equal(validateSafeEndpointUrl("http://example.com/api", { loopbackOnlyHttp: true }).ok, false);
    assert.equal(validateSafeEndpointUrl("http://127.0.0.1:4321/", { loopbackOnlyHttp: true }).ok, true);
    assert.equal(
      validateSafeEndpointUrl("https://facade.example.com/_pi-roam/rpc", {
        requireHttps: true,
        forbidPathSubstrings: ["/_pi-roam/"],
      }).ok,
      false,
    );

    const ok = validateSafeEndpointUrl("https://api.example.com/v1///", { requireHttps: true });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.normalized, "https://api.example.com/v1");
    }
  });

  it("sanitizeSiteNavigationPath blocks redirects, traversal, encoded separators, and sensitive query keys", () => {
    const nav = { allowPath: true, allowHash: true, allowQueryKeys: ["tab", "filter", "token"] };
    assert.equal(sanitizeSiteNavigationPath("//evil.example", nav).ok, false);
    assert.equal(sanitizeSiteNavigationPath("https://evil.example/x", nav).ok, false);
    assert.equal(sanitizeSiteNavigationPath("javascript:void(0)", nav).ok, false);
    assert.equal(sanitizeSiteNavigationPath("vbscript:msgbox(1)", nav).ok, false);
    assert.equal(sanitizeSiteNavigationPath("data:text/html,<script>", nav).ok, false);
    assert.equal(sanitizeSiteNavigationPath("\\evil.example", nav).ok, false);
    assert.equal(sanitizeSiteNavigationPath("/a/../b", nav).ok, false);
    assert.equal(sanitizeSiteNavigationPath("/a%2fb", nav).ok, false);
    assert.equal(sanitizeSiteNavigationPath("/ok?token=leak", nav).ok, false);
    assert.equal(sanitizeSiteNavigationPath("/ok?access_token=abc", nav).ok, false);

    const ok = sanitizeSiteNavigationPath("/docs?tab=api&drop=1&filter=v1#intro", nav);
    assert.deepEqual(ok, { ok: true, sanitized: "/docs?tab=api&filter=v1#intro" });

    const stripped = sanitizeSiteNavigationPath("/docs?tab=api#intro", {
      allowPath: false,
      allowHash: false,
      allowQueryKeys: ["tab"],
    });
    assert.deepEqual(stripped, { ok: true, sanitized: "/?tab=api" });
  });

  it("validateSiteDescriptor enforces Q10 (scope + non-escalation) and Q13 (delivery target + public facade)", () => {
    const localOk = validateSiteDescriptor(
      {
        schema: SITE_DESCRIPTOR_SCHEMA,
        id: "docs-preview",
        title: "Docs Preview",
        scope: "work",
        visibility: "local",
        domain: "localhost",
        entryUrl: "http://127.0.0.1:4321/",
        renderMode: "iframe",
        navigation: { allowPath: true, allowHash: true, allowQueryKeys: ["tab", "secret"] },
        extraUnknownField: "stripped",
      },
      { expectedScope: "work" },
    );
    assert.equal(localOk.ok, true);
    if (localOk.ok) {
      assert.deepEqual(localOk.descriptor.navigation.allowQueryKeys, ["tab"]);
      assert.equal("extraUnknownField" in (localOk.descriptor as unknown as Record<string, unknown>), false);
    }

    // Q10: scope mismatch & visibility escalation blocked
    assert.equal(
      validateSiteDescriptor(
        {
          schema: SITE_DESCRIPTOR_SCHEMA,
          id: "docs-preview",
          title: "Docs",
          scope: "home",
          visibility: "local",
          domain: "localhost",
          entryUrl: "http://127.0.0.1:4321/",
        },
        { expectedScope: "work" },
      ).ok,
      false,
    );
    assert.equal(
      validateSiteDescriptor(
        {
          schema: SITE_DESCRIPTOR_SCHEMA,
          id: "docs-preview",
          title: "Docs",
          scope: "work",
          visibility: "public",
          domain: "docs.example.com",
          entryUrl: "https://docs.example.com/",
          deliveryTarget: "static-deploy",
        },
        { existingVisibility: "private" },
      ).ok,
      false,
    );

    // Q13: local/private reject deliveryTarget, publicInteraction, publicFacadeUrl
    assert.equal(
      validateSiteDescriptor({
        schema: SITE_DESCRIPTOR_SCHEMA,
        id: "local-bad",
        title: "Local",
        scope: "home",
        visibility: "local",
        domain: "localhost",
        entryUrl: "http://127.0.0.1:4321/",
        deliveryTarget: "static-deploy",
      }).ok,
      false,
    );
    assert.equal(
      validateSiteDescriptor({
        schema: SITE_DESCRIPTOR_SCHEMA,
        id: "priv-bad",
        title: "Priv",
        scope: "work",
        visibility: "private",
        domain: "priv.example.com",
        entryUrl: "https://priv.example.com/",
        publicInteraction: "public-guide",
      }).ok,
      false,
    );

    // Q13: public requires deliveryTarget; public-guide requires HTTPS facade without /_pi-roam/
    assert.equal(
      validateSiteDescriptor({
        schema: SITE_DESCRIPTOR_SCHEMA,
        id: "pub-no-target",
        title: "Pub",
        scope: "work",
        visibility: "public",
        domain: "pub.example.com",
        entryUrl: "https://pub.example.com/",
      }).ok,
      false,
    );
    assert.equal(
      validateSiteDescriptor({
        schema: SITE_DESCRIPTOR_SCHEMA,
        id: "pub-bad-facade",
        title: "Pub",
        scope: "work",
        visibility: "public",
        domain: "pub.example.com",
        entryUrl: "https://pub.example.com/",
        deliveryTarget: "edge-proxy",
        publicInteraction: "public-guide",
        publicFacadeUrl: "https://facade.example.com/_pi-roam/internal",
      }).ok,
      false,
    );

    const pubOk = validateSiteDescriptor({
      schema: SITE_DESCRIPTOR_SCHEMA,
      id: "pub-ok",
      title: "Pub Guide",
      scope: "work",
      visibility: "public",
      domain: "pub.example.com",
      entryUrl: "https://pub.example.com/",
      deliveryTarget: "edge-proxy",
      publicInteraction: "public-guide",
      publicFacadeUrl: "https://facade.example.com/guide",
    });
    assert.equal(pubOk.ok, true);
  });

  it("createPublicGuideIntervention unconditionally denies every tool", () => {
    const intervention = createPublicGuideIntervention();
    const res = intervention.evaluateTool!(makeCtx(), {
      callId: "c1",
      toolName: "shell_exec",
      args: { cmd: "ls" },
    });
    assert.deepEqual(res, {
      action: "deny",
      reason: "public_guide_zero_tool_wall:shell_exec",
    });
  });
});

describe("SlackApprovalGateway superseded status & ADR 0032 v1 encryption compatibility", () => {
  it("transitions pending approvals to superseded and rejects signed actions on superseded runs", () => {
    const gateway = new SlackApprovalGateway();
    const now = 1_700_000_000;
    const rec1 = gateway.createPendingApproval({
      runId: "run-1",
      traceId: "tr-1",
      action: "deploy",
      packet: { siteId: "docs" },
      ttlSeconds: 3600,
      nowEpochSeconds: now,
    });
    const rec2 = gateway.createPendingApproval({
      runId: "run-2",
      traceId: "tr-2",
      action: "deploy",
      packet: { siteId: "docs" },
      ttlSeconds: 3600,
      nowEpochSeconds: now,
    });
    gateway.createPendingApproval({
      runId: "run-3",
      traceId: "tr-3",
      action: "other",
      packet: { siteId: "home" },
      ttlSeconds: 3600,
      nowEpochSeconds: now,
    });

    const single = gateway.supersedePendingApproval("run-1", now + 10, "site_edited");
    assert.equal(single.superseded, true);
    assert.equal(gateway.get("run-1")?.status, "superseded");
    assert.equal(gateway.get("run-1")?.supersededReason, "site_edited");

    const bulk = gateway.supersedeMatching((r) => r.action === "deploy", now + 20, "batch_edit");
    assert.deepEqual(bulk, ["run-2"]);
    assert.equal(gateway.get("run-2")?.status, "superseded");
    assert.equal(gateway.get("run-3")?.status, "awaiting_approval");

    const payload = {
      runId: rec1.runId,
      actorId: "ops-lead",
      decision: "approved" as const,
      action: rec1.action,
      scopeRevision: rec1.scopeRevision,
      deliveryId: "dlv-sup-1",
    };
    const rawBody = JSON.stringify(payload);
    const sig = computeSlackSignature("secret", now + 30, rawBody);
    const outcome = gateway.handleSignedSlackAction({
      signingSecret: "secret",
      approverAllowlist: ["ops-lead"],
      timestampSeconds: now + 30,
      rawBody,
      signatureHeader: sig,
      payload,
      nowEpochSeconds: now + 30,
    });
    assert.equal(outcome.accepted, false);
    assert.equal(outcome.status, "superseded");
    assert.equal(outcome.shouldTriggerWork, false);
    assert.equal(outcome.reason, "approval_superseded");

    // Suppress unused warning if linter checks rec2
    assert.equal(rec2.runId, "run-2");
  });

  it("preserves exact agent-durable-at-rest-v1 envelope key derivation and decryption across key rotation", () => {
    const v1Secret = "v1-super-secret-key-material-012345";
    const v2Secret = "v2-rotated-secret-key-material-9876";
    const aad = "pi-durable:tenant-a:sess-1:entry-1";
    const payload = { note: "must remain decryptable after ADR 0032 rename" };

    // Seal independently using the exact v1 KDF string `agent-durable-at-rest-v1:${keyId}:${aad}`
    const derivedKey = crypto
      .createHmac("sha256", v1Secret)
      .update(`agent-durable-at-rest-v1:k1:${aad}`, "utf8")
      .digest();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", derivedKey, iv);
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
    const authTag = cipher.getAuthTag();

    const externalV1Envelope = {
      version: 1 as const,
      algorithm: "aes-256-gcm" as const,
      keyId: "k1",
      aad,
      iv: iv.toString("base64"),
      authTag: authTag.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };

    // Decrypt using rotated keyring (activeKeyId = k2, retaining k1)
    const rotatedRing = { activeKeyId: "k2", keys: { k1: v1Secret, k2: v2Secret } };
    const opened = openPayloadAtRest<typeof payload>(externalV1Envelope, aad, rotatedRing);
    assert.deepEqual(opened, payload);

    // And confirm sealPayloadAtRest produces v1 envelopes still openable with the same key ring
    const sealedByLib = sealPayloadAtRest(payload, aad, rotatedRing);
    assert.equal(sealedByLib.keyId, "k2");
    assert.deepEqual(openPayloadAtRest<typeof payload>(sealedByLib, aad, rotatedRing), payload);
  });
});
