import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  AgentBlindStepUpCoordinator,
  EncryptedCheckpointStore,
  PatchBus,
  constrainAuthority,
  createEd25519AuditSigner,
  createStepUpHarnessIntervention,
  evaluateActionPolicy,
  openPayloadAtRest,
  sealPayloadAtRest,
  signStepUpChallengeEd25519,
  signStepUpWebAuthnAssertion,
  verifyEd25519AuditEnvelope,
  type ActionPolicyRule,
  type AtRestKeyRing,
  type CheckpointRecord,
  type CheckpointStore,
  type WebAuthnRegisteredPasskey,
} from "../src/index.js";

class MemoryCheckpointStore implements CheckpointStore {
  readonly raw = new Map<string, { record: CheckpointRecord; payload: Record<string, unknown> }>();

  async put(record: CheckpointRecord, payload: Record<string, unknown>): Promise<CheckpointRecord> {
    this.raw.set(`${record.tenantId}:${record.sessionId}:${record.checkpointId}`, {
      record: structuredClone(record),
      payload: structuredClone(payload),
    });
    return record;
  }

  async get(
    tenantId: string,
    sessionId: string,
    checkpointId?: string,
  ): Promise<{ record: CheckpointRecord; payload: Record<string, unknown> } | null> {
    if (checkpointId) {
      return this.raw.get(`${tenantId}:${sessionId}:${checkpointId}`) ?? null;
    }
    const matches = [...this.raw.values()].filter(
      (x) => x.record.tenantId === tenantId && x.record.sessionId === sessionId,
    );
    return matches.at(-1) ?? null;
  }

  async listHistory(tenantId: string, sessionId: string, limit?: number): Promise<CheckpointRecord[]> {
    const items = [...this.raw.values()]
      .filter((x) => x.record.tenantId === tenantId && x.record.sessionId === sessionId)
      .map((x) => x.record);
    return limit ? items.slice(-limit) : items;
  }
}

const RULES: readonly ActionPolicyRule[] = [
  { actionPattern: "status.read", tier: "observe", allowUntrustedVoice: true },
  { actionPattern: "worktree.edit", tier: "work" },
  { actionPattern: "release.stage", tier: "operator" },
  { actionPattern: "prod.deploy", tier: "step_up_signed", stepUpMode: "dual_party", challengeTtlSeconds: 120 },
  { actionPattern: "hook.pre_push", tier: "step_up_signed", stepUpMode: "ssh_key", challengeTtlSeconds: 60 },
  { actionPattern: "hook.pre_merge", tier: "step_up_signed", stepUpMode: "passkey", challengeTtlSeconds: 60 },
];

describe("encrypted-at-rest (AES-256-GCM + AAD + key rotation)", () => {
  it("seals and opens payloads with key rotation and rejects tampering or AAD swap", async () => {
    const ringV1: AtRestKeyRing = {
      activeKeyId: "k1",
      keys: { k1: "master-secret-key-version-one-123456" },
    };
    const ringV2: AtRestKeyRing = {
      activeKeyId: "k2",
      keys: {
        k1: "master-secret-key-version-one-123456",
        k2: "master-secret-key-version-two-654321",
      },
    };

    const envelope = sealPayloadAtRest({ token: "top-secret-value" }, "tenant-a:sess-1:cp-1", ringV1);
    assert.equal(envelope.keyId, "k1");
    assert.ok(!envelope.ciphertext.includes("top-secret-value"));

    // Rotate key: v2 ring can still open v1 envelope.
    const opened = openPayloadAtRest<{ token: string }>(envelope, "tenant-a:sess-1:cp-1", ringV2);
    assert.equal(opened.token, "top-secret-value");

    // Wrong AAD fails closed.
    assert.throws(
      () => openPayloadAtRest(envelope, "tenant-b:sess-1:cp-1", ringV2),
      /at_rest_aad_mismatch/,
    );

    // Tampered ciphertext fails GCM auth tag verification.
    const tampered = {
      ...envelope,
      ciphertext: Buffer.from("tampered-bytes-not-valid").toString("base64"),
    };
    assert.throws(() => openPayloadAtRest(tampered, "tenant-a:sess-1:cp-1", ringV2));

    // EncryptedCheckpointStore keeps plaintext out of backing store.
    const inner = new MemoryCheckpointStore();
    const store = new EncryptedCheckpointStore(inner, ringV1);
    await store.put(
      { tenantId: "t1", sessionId: "s1", checkpointId: "cp1", createdAt: "2026-12-23T00:00:00Z" },
      { secretNote: "frozen-agent-state-xyz" },
    );
    const storedRaw = JSON.stringify(inner.raw.get("t1:s1:cp1")?.payload);
    assert.ok(!storedRaw.includes("frozen-agent-state-xyz"));
    const loaded = await store.get("t1", "s1", "cp1");
    assert.equal(loaded?.payload.secretNote, "frozen-agent-state-xyz");

    // Cross-tenant swap of inner record fails AAD check.
    const originalEntry = inner.raw.get("t1:s1:cp1")!;
    inner.raw.set("t2:s1:cp1", {
      record: { ...originalEntry.record, tenantId: "t2" },
      payload: originalEntry.payload,
    });
    await assert.rejects(() => store.get("t2", "s1", "cp1"), /at_rest_aad_mismatch/);
  });
});

describe("4-tier RBAC, voice authority firewall, and PatchBus taint lattice", () => {
  it("preserves taint across patch cables and escalates untrusted voice mutations", async () => {
    assert.equal(constrainAuthority("spoken_untrusted", "operator_verified"), "spoken_untrusted");
    assert.equal(constrainAuthority("external_untrusted", "spoken_untrusted"), "external_untrusted");
    assert.equal(constrainAuthority("operator_verified", "spoken_untrusted"), "spoken_untrusted");

    const voiceStatus = evaluateActionPolicy({
      rules: RULES,
      action: "status.read",
      actor: { actorId: "ops-owner", roles: ["owner"], authority: "spoken_untrusted" },
      args: {},
    });
    assert.equal(voiceStatus.decision, "allow");

    const voiceStage = evaluateActionPolicy({
      rules: RULES,
      action: "release.stage",
      actor: { actorId: "ops-owner", roles: ["owner"], authority: "spoken_untrusted" },
      args: { releaseId: "r1" },
    });
    assert.equal(voiceStage.decision, "require_step_up");

    const unmapped = evaluateActionPolicy({
      rules: RULES,
      action: "unknown.danger",
      actor: { actorId: "ops-owner", roles: ["owner"], authority: "operator_verified" },
      args: {},
    });
    assert.equal(unmapped.decision, "deny");

    const bus = new PatchBus();
    bus.connect({
      cableId: "mic-to-stage",
      sourceId: "voice-mic",
      sourcePort: "transcript",
      targetId: "deployer",
      targetPort: "in",
      action: "release.stage",
      maxAuthority: "operator_verified", // must NOT elevate spoken_untrusted
    });
    bus.connect({
      cableId: "mic-to-status",
      sourceId: "voice-mic",
      sourcePort: "transcript",
      targetId: "observer",
      targetPort: "in",
      action: "status.read",
    });

    const received: string[] = [];
    bus.subscribe("observer", "in", (env) => {
      received.push(env.authority);
    });

    const result = await bus.emit({
      sourceId: "voice-mic",
      sourcePort: "transcript",
      payload: { text: "stage prod" },
      authority: "spoken_untrusted",
      actorId: "ops-owner",
      roles: ["owner"],
      traceId: "tr-1",
      policyRules: RULES,
    });

    assert.equal(result.delivered.length, 1);
    assert.equal(result.delivered[0]?.authority, "spoken_untrusted");
    assert.deepEqual(received, ["spoken_untrusted"]);
    assert.equal(result.stepUpRequired.length, 1);
    assert.equal(result.stepUpRequired[0]?.action, "release.stage");
  });
});

describe("SSH key & WebAuthn Passkey agent-blind step-up coordinator", () => {
  it("verifies Ed25519 SSH key proofs, rejects tampering/expiry/replay, and enforces dual-party", async () => {
    const builderSsh = crypto.generateKeyPairSync("ed25519");
    const reviewerSsh = crypto.generateKeyPairSync("ed25519");
    const rogueSsh = crypto.generateKeyPairSync("ed25519");
    const auditSigner = createEd25519AuditSigner("audit-seed-super-secret-value-123");

    let now = 1_700_000_000;
    const coordinator = new AgentBlindStepUpCoordinator({
      allowedSshSigners: [
        {
          actorId: "builder-alice",
          keyId: "k-builder",
          publicKeyPem: builderSsh.publicKey.export({ type: "spki", format: "pem" }).toString(),
          roles: ["owner"],
        },
        {
          actorId: "reviewer-alex",
          keyId: "k-reviewer",
          publicKeyPem: reviewerSsh.publicKey.export({ type: "spki", format: "pem" }).toString(),
          roles: ["owner"],
        },
      ],
      auditSigner,
      nowEpochSec: () => now,
    });

    // Dual-party deploy rejects self-approval, accepts independent reviewer, and emits signed audit.
    const ch = coordinator.mintChallenge({
      runId: "run-1",
      traceId: "tr-1",
      turn: 4,
      action: "prod.deploy",
      scopeRevision: "rev-abc123",
      requiredMode: "dual_party",
      requestedByActorId: "builder-alice",
      ttlSeconds: 60,
    });

    const rogueProof = signStepUpChallengeEd25519(
      ch,
      rogueSsh.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      "k-reviewer",
      "reviewer-alex",
    );
    const badKeyRes = await coordinator.resolveChallenge({
      challengeId: ch.challengeId,
      expectedScopeRevision: "rev-abc123",
      proof: rogueProof,
    });
    assert.equal(badKeyRes.status, "denied");
    assert.equal(badKeyRes.reason, "ssh_signature_invalid");

    const badScope = await coordinator.resolveChallenge({
      challengeId: ch.challengeId,
      expectedScopeRevision: "rev-TAMPERED",
      proof: signStepUpChallengeEd25519(
        ch,
        reviewerSsh.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        "k-reviewer",
        "reviewer-alex",
      ),
    });
    assert.equal(badScope.status, "denied");
    assert.equal(badScope.reason, "scope_revision_mismatch");

    const selfProof = signStepUpChallengeEd25519(
      ch,
      builderSsh.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      "k-builder",
      "builder-alice",
    );
    const selfRes = await coordinator.resolveChallenge({
      challengeId: ch.challengeId,
      expectedScopeRevision: "rev-abc123",
      proof: selfProof,
    });
    assert.equal(selfRes.status, "denied");
    assert.equal(selfRes.reason, "dual_party_independent_verifier_required");

    const okProof = signStepUpChallengeEd25519(
      ch,
      reviewerSsh.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      "k-reviewer",
      "reviewer-alex",
    );
    const okRes = await coordinator.resolveChallenge({
      challengeId: ch.challengeId,
      expectedScopeRevision: "rev-abc123",
      proof: okProof,
      executePrivileged: async () => ({
        rawOutputForDigest: "DEPLOY_OK_TOKEN_SECRET_XYZ",
        redactedOutput: { deployed: true },
      }),
    });
    assert.equal(okRes.status, "approved");
    assert.equal(okRes.decidedBy, "reviewer-alex");
    assert.equal(okRes.proofKind, "ssh_key");
    assert.ok(okRes.outputDigest);
    assert.ok(!JSON.stringify(okRes).includes("DEPLOY_OK_TOKEN_SECRET_XYZ"));
    assert.ok(!JSON.stringify(okRes).includes(okProof.signatureBase64Url));

    // Verify signed ISO 42001 audit envelope.
    assert.equal(
      verifyEd25519AuditEnvelope({
        fields: {
          revisionId: ch.scopeRevision,
          source: "agent-blind-step-up",
          endpoint: ch.action,
          body: JSON.stringify({
            receiptId: okRes.receiptId,
            challengeId: ch.challengeId,
            decidedBy: "reviewer-alex",
            proofKind: "ssh_key",
            outputDigest: okRes.outputDigest,
          }),
        },
        verifier: okRes.auditVerifier!,
        signature: okRes.auditSignature!,
      }),
      true,
    );

    // Nonce replay is blocked.
    const replayRes = await coordinator.resolveChallenge({
      challengeId: ch.challengeId,
      expectedScopeRevision: "rev-abc123",
      proof: okProof,
    });
    assert.equal(replayRes.status, "denied");
    assert.equal(replayRes.reason, "challenge_already_consumed");

    // Expired challenge fails.
    const expCh = coordinator.mintChallenge({
      runId: "run-2",
      traceId: "tr-2",
      turn: 1,
      action: "hook.pre_push",
      scopeRevision: "rev-exp",
      requiredMode: "ssh_key",
      requestedByActorId: "builder-alice",
      ttlSeconds: 10,
    });
    now += 15;
    const expRes = await coordinator.resolveChallenge({
      challengeId: expCh.challengeId,
      expectedScopeRevision: "rev-exp",
      proof: signStepUpChallengeEd25519(
        expCh,
        builderSsh.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        "k-builder",
        "builder-alice",
      ),
    });
    assert.equal(expRes.status, "expired");
  });

  it("verifies WebAuthn P-256 Passkey proofs with UP+UV flags, origin, and monotonic signCount", async () => {
    const passkeyPair = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const registry: WebAuthnRegisteredPasskey[] = [
      {
        credentialId: "cred-owner-1",
        actorId: "ops-owner",
        publicKeyPem: passkeyPair.publicKey.export({ type: "spki", format: "pem" }).toString(),
        rpId: "console.example.test",
        allowedOrigins: ["https://console.example.test"],
        roles: ["owner"],
        signCount: 5,
      },
    ];
    const coordinator = new AgentBlindStepUpCoordinator({
      registeredPasskeys: registry,
      nowEpochSec: () => 1_700_000_000,
    });

    const ch = coordinator.mintChallenge({
      runId: "run-p",
      traceId: "tr-p",
      turn: 2,
      action: "hook.pre_merge",
      scopeRevision: "rev-merge-1",
      requiredMode: "passkey",
      requestedByActorId: "ops-owner",
      ttlSeconds: 60,
    });

    const privPem = passkeyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    // Missing UV bit (UP=0x01 only) fails.
    const noUv = await coordinator.resolveChallenge({
      challengeId: ch.challengeId,
      expectedScopeRevision: "rev-merge-1",
      proof: signStepUpWebAuthnAssertion({
        challenge: ch,
        credentialId: "cred-owner-1",
        privateKeyPem: privPem,
        rpId: "console.example.test",
        origin: "https://console.example.test",
        signCount: 6,
        flags: 0x01,
      }),
    });
    assert.equal(noUv.status, "denied");
    assert.equal(noUv.reason, "passkey_user_verification_required");

    // Wrong origin fails.
    const badOrigin = await coordinator.resolveChallenge({
      challengeId: ch.challengeId,
      expectedScopeRevision: "rev-merge-1",
      proof: signStepUpWebAuthnAssertion({
        challenge: ch,
        credentialId: "cred-owner-1",
        privateKeyPem: privPem,
        rpId: "console.example.test",
        origin: "https://evil.example",
        signCount: 6,
      }),
    });
    assert.equal(badOrigin.status, "denied");
    assert.equal(badOrigin.reason, "passkey_origin_denied");

    // Replayed signCount <= 5 fails.
    const badCount = await coordinator.resolveChallenge({
      challengeId: ch.challengeId,
      expectedScopeRevision: "rev-merge-1",
      proof: signStepUpWebAuthnAssertion({
        challenge: ch,
        credentialId: "cred-owner-1",
        privateKeyPem: privPem,
        rpId: "console.example.test",
        origin: "https://console.example.test",
        signCount: 5,
      }),
    });
    assert.equal(badCount.status, "denied");
    assert.equal(badCount.reason, "passkey_signcount_replay");

    // Valid assertion passes and advances signCount to 6.
    const valid = await coordinator.resolveChallenge({
      challengeId: ch.challengeId,
      expectedScopeRevision: "rev-merge-1",
      proof: signStepUpWebAuthnAssertion({
        challenge: ch,
        credentialId: "cred-owner-1",
        privateKeyPem: privPem,
        rpId: "console.example.test",
        origin: "https://console.example.test",
        signCount: 6,
      }),
    });
    assert.equal(valid.status, "approved");
    assert.equal(valid.proofKind, "passkey");
    assert.equal(registry[0]!.signCount, 6);

    // HarnessIntervention emits require_approval for Tier-3.
    const intervention = createStepUpHarnessIntervention({
      rules: RULES,
      resolveActor: () => ({ actorId: "ops-owner", roles: ["owner"], authority: "spoken_untrusted" }),
      coordinator,
    });
    const decision = await intervention.evaluateTool!(
      {
        traceId: "tr-h",
        sessionId: "sess-h",
        tenantId: "t1",
        turn: 1,
        messages: [],
        tokensUsed: 0,
        estimatedCostUsd: 0,
        metadata: {},
      },
      { callId: "c1", toolName: "hook.pre_merge", args: { pr: 1448 } },
    );
    assert.equal(decision.action, "require_approval");
  });
});
