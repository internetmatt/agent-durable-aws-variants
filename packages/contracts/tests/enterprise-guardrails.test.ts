import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import {
  buildStashMountEntry,
  createEd25519AuditSigner,
  evaluateCredentialBinding,
  evaluateDeciderGate,
  evaluateManagedMcpRequest,
  resolveEffectivePolicy,
  validateAiSupplierAssessment,
  validateAiSystemInventoryEntry,
  verifyEd25519AuditEnvelope,
} from "../src/index.ts";

describe("Enterprise guardrails (OCE + ISO/IEC 42001 + Strands Decider/Stash)", () => {
  it("signs and verifies runtime audit/replay envelopes with Ed25519 and rejects tampering", () => {
    const secret = "runtime-audit-seed-secret-value-001";
    const signer = createEd25519AuditSigner(secret);
    const envelope = signer.sign({
      revisionId: "rev-01",
      source: "mcp-hub",
      endpoint: "tools/call:state.save_checkpoint",
      body: '{"ok":true}',
    });
    assert.equal(verifyEd25519AuditEnvelope(envelope), true);

    // Tampered payload fails verification
    assert.equal(
      verifyEd25519AuditEnvelope({
        ...envelope,
        fields: { ...envelope.fields, body: '{"ok":false}' },
      }),
      false,
    );

    // Possessing sha256(secret) alone cannot forge the signature
    const digest = crypto.createHash("sha256").update(secret).digest("hex");
    const digestSigner = createEd25519AuditSigner(digest);
    const forged = digestSigner.sign(envelope.fields);
    assert.notEqual(forged.verifier, envelope.verifier);
  });

  it("separates network vs credential rules and fails closed on unenforceable per-binary scope", () => {
    const binding = {
      networkRules: [{ host: "api.github.com", port: 443, pathPrefix: "/repos/" }],
      credentialInjectionRules: [
        {
          sourceId: "gh-src-1",
          host: "api.github.com",
          port: 443,
          pathPrefix: "/repos/",
          headerName: "Authorization",
          placeholder: "Bearer __CRED_PLACEHOLDER__",
          scope: "binary" as const,
          binaryPath: "/usr/bin/git",
          access: "read" as const,
        },
      ],
    };

    // Sandbox without per-binary rule enforcement (e.g. process-wide rules) MUST reject
    const refused = evaluateCredentialBinding({
      sandboxCapabilities: { supportsPerBinaryRules: false },
      binding,
      request: { host: "api.github.com", port: 443, path: "/repos/org/app", method: "GET", binaryPath: "/usr/bin/git" },
    });
    assert.deepEqual(refused, { allowed: false, reason: "unenforceable_binary_scope" });

    // Supported sandbox: matching binary + GET -> injects credential
    const allowedInject = evaluateCredentialBinding({
      sandboxCapabilities: { supportsPerBinaryRules: true },
      binding,
      request: {
        host: "api.github.com",
        port: 443,
        path: "/repos/org/app",
        method: "GET",
        binaryPath: "/usr/bin/git",
        headerValue: "Bearer __CRED_PLACEHOLDER__",
      },
    });
    assert.deepEqual(allowedInject, {
      allowed: true,
      injectCredential: true,
      sourceId: "gh-src-1",
      headerName: "Authorization",
    });

    // Different binary gets network permission WITHOUT credential injection
    const allowedNoCred = evaluateCredentialBinding({
      sandboxCapabilities: { supportsPerBinaryRules: true },
      binding,
      request: { host: "api.github.com", port: 443, path: "/repos/org/app", method: "GET", binaryPath: "/usr/bin/curl" },
    });
    assert.deepEqual(allowedNoCred, { allowed: true, injectCredential: false });

    // Read-only credential rejects mutating POST
    const readOnlyFail = evaluateCredentialBinding({
      sandboxCapabilities: { supportsPerBinaryRules: true },
      binding,
      request: { host: "api.github.com", port: 443, path: "/repos/org/app/pulls", method: "POST", binaryPath: "/usr/bin/git" },
    });
    assert.deepEqual(readOnlyFail, { allowed: false, reason: "read_only_violation" });
  });

  it("enforces installation policy ceilings with narrow-only overrides and auto-reviewer enum guard", () => {
    const resolved = resolveEffectivePolicy({
      installationCeiling: {
        version: "v1",
        allowedEgressHosts: ["api.anthropic.com", "api.github.com"],
        auditCapture: { enabled: true, contentRetentionDays: 30, maxItemBytes: 1024, capacityBytes: 8192 },
        allowNamespaceOverride: true,
      },
      namespaceOverride: {
        allowedEgressHosts: ["api.github.com", "evil.example.com"],
        auditCapture: { contentRetentionDays: 90, maxItemBytes: 512, capacityBytes: 99_999 },
      },
      approvalPolicy: "on-request",
      autoReviewerEnabled: true,
    });
    assert.deepEqual(resolved.allowedEgressHosts, ["api.github.com"]);
    assert.deepEqual(resolved.auditCapture, {
      enabled: true,
      contentRetentionDays: 30,
      maxItemBytes: 512,
      capacityBytes: 8192,
    });

    assert.throws(
      () =>
        resolveEffectivePolicy({
          installationCeiling: {
            version: "v1",
            allowedEgressHosts: [],
            auditCapture: { enabled: false, contentRetentionDays: 7, maxItemBytes: 512, capacityBytes: 4096 },
            allowNamespaceOverride: false,
          },
          approvalPolicy: "never",
          autoReviewerEnabled: true,
        }),
      /auto_reviewer_requires_explicit_approval_policy/,
    );
  });

  it("enforces strict Managed MCP policies, Decider gates, Stash redaction, and ISO 42001 schemas", () => {
    const mcpPolicy = {
      strictToolNames: true as const,
      pinnedVersions: ["2025-06-18"],
      allowedRules: [{ method: "tools/call", toolGlob: "skills.*" }],
      withdrawnSourceIds: ["revoked-src"],
    };
    assert.deepEqual(
      evaluateManagedMcpRequest({
        policy: mcpPolicy,
        request: { mcpVersion: "2025-06-18", method: "tools/call", toolName: "skills.read" },
      }),
      { allowed: true },
    );
    assert.equal(
      evaluateManagedMcpRequest({
        policy: mcpPolicy,
        request: { mcpVersion: "2024-01-01", method: "tools/call", toolName: "skills.read" },
      }).allowed,
      false,
    );
    assert.equal(
      evaluateManagedMcpRequest({
        policy: mcpPolicy,
        request: { mcpVersion: "2025-06-18", method: "tools/call", toolName: "skills.read", sourceId: "revoked-src" },
      }).allowed,
      false,
    );

    // Decider gate
    assert.equal(
      evaluateDeciderGate({
        result: { mode: "noul", answer: true, confidence: 0.6 },
        minConfidence: 0.85,
        highRiskAction: false,
      }).decision,
      "escalate_hitl",
    );
    assert.equal(
      evaluateDeciderGate({
        result: { mode: "noul", answer: true, confidence: 0.99 },
        minConfidence: 0.85,
        highRiskAction: true,
      }).decision,
      "escalate_hitl",
    );
    assert.equal(
      evaluateDeciderGate({
        result: { mode: "noul", answer: false, confidence: 0.95 },
        minConfidence: 0.85,
        highRiskAction: false,
      }).decision,
      "deny",
    );

    // Stash progressive disclosure redacts tokens
    const fakeToken = ["Bearer", "example_token_value_1234567890"].join(" ");
    const entry = buildStashMountEntry({
      relativePath: "notes/context.md",
      content: `Header ${fakeToken} ` + "x".repeat(300),
      maxPreviewChars: 60,
    });
    assert.equal(entry.truncated, true);
    assert.equal(entry.preview.includes("example_token_value"), false);
    assert.ok(entry.preview.includes("[REDACTED]"));

    // ISO 42001 schemas
    assert.doesNotThrow(() =>
      validateAiSystemInventoryEntry({
        id: "agent-durable-hub",
        name: "Durable MCP Hub",
        modelProvider: "anthropic",
        modelId: "claude-sonnet",
        skills: ["repo-review"],
        allowedMcpTools: ["skills.read"],
        dataSources: ["workspace-files"],
        credentialSources: ["proxy-managed"],
        intendedUse: "Scoped engineering automation",
        prohibitedUse: "Autonomous merges or credential export",
        humanOwner: "platform-lead",
        evidenceLevel: "fixture",
      }),
    );
    assert.doesNotThrow(() =>
      validateAiSupplierAssessment({
        provider: "anthropic",
        dataCategoriesSent: ["prompts", "code-diffs"],
        retentionTermsUrl: "https://example.com/privacy",
        checkedAtIso: "2026-12-23T00:00:00Z",
        credentialCustody: "proxy-managed",
        humanOwner: "security-lead",
      }),
    );
  });
});
