import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  AgentBlindStepUpCoordinator,
  PatchBus,
  createEd25519AuditSigner,
  signStepUpWebAuthnAssertion,
  type ActionPolicyRule,
  type AtRestKeyRing,
  type StepUpChallenge,
  type WebAuthnRegisteredPasskey,
} from "@agent-durable/contracts";
import {
  EncryptedPiDurableStorage,
  InMemoryPiDurableStorage,
  PiDurableReplayRunner,
  runAgentBlindStepUpTurn,
} from "../src/index.js";

describe("EncryptedPiDurableStorage + Agent-Blind Step-Up Turn", () => {
  it("encrypts every durable log entry at rest and runs a frozen agent-blind Passkey turn", async () => {
    const keyRing: AtRestKeyRing = {
      activeKeyId: "k-pi-1",
      keys: { "k-pi-1": "pi-durable-at-rest-master-secret-9876" },
    };
    const rawStorage = new InMemoryPiDurableStorage();
    const encryptedStorage = new EncryptedPiDurableStorage(rawStorage, keyRing, "tenant-work");
    const runner = new PiDurableReplayRunner(encryptedStorage);

    const passkeyPair = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const registry: WebAuthnRegisteredPasskey[] = [
      {
        credentialId: "cred-work-1",
        actorId: "ops-owner",
        publicKeyPem: passkeyPair.publicKey.export({ type: "spki", format: "pem" }).toString(),
        rpId: "work.example.test",
        allowedOrigins: ["https://work.example.test"],
        roles: ["owner"],
        signCount: 1,
      },
    ];
    const coordinator = new AgentBlindStepUpCoordinator({
      registeredPasskeys: registry,
      auditSigner: createEd25519AuditSigner("work-audit-seed-secret-123456"),
      nowEpochSec: () => 1_700_000_000,
    });

    const rules: readonly ActionPolicyRule[] = [
      { actionPattern: "deploy.prod", tier: "step_up_signed", stepUpMode: "passkey", challengeTtlSeconds: 120 },
    ];
    const bus = new PatchBus();
    let capturedChallenge: StepUpChallenge | undefined;
    let capturedCallbackId: string | undefined;
    const busNotified: string[] = [];

    bus.connect({
      cableId: "stepup-to-projector",
      sourceId: "step-up-gate",
      sourcePort: "challenge",
      targetId: "projector-ui",
      targetPort: "approvals",
    });
    bus.subscribe("projector-ui", "approvals", (env) => {
      busNotified.push(env.cableId);
    });

    const turnInput = {
      runner,
      sessionId: "sess-frozen-1",
      traceId: "trace-frozen-1",
      turn: 3,
      action: "deploy.prod",
      args: { env: "prod", sha: "abc1234" },
      actor: { actorId: "ops-owner", roles: ["owner"] as const, authority: "spoken_untrusted" as const },
      rules,
      coordinator,
      patchBus: bus,
      onChallengeMinted: (challenge: StepUpChallenge, callbackId: string) => {
        capturedChallenge = challenge;
        capturedCallbackId = callbackId;
      },
    };

    // 1. First invocation suspends at the Tier-3 boundary (agent stops here).
    const first = await runAgentBlindStepUpTurn(turnInput);
    assert.equal(first.status, "suspended");
    assert.equal(first.kind, "callback");
    assert.ok(capturedChallenge);
    assert.ok(capturedCallbackId);
    assert.deepEqual(busNotified, ["stepup-to-projector"]);

    // Backing log payloads must NOT contain plaintext action or args (entry.name stays metadata for replay lookup).
    const rawEntries = rawStorage.list("sess-frozen-1");
    assert.ok(rawEntries.length >= 2);
    const serializedPayloads = JSON.stringify(rawEntries.map((entry) => entry.payload));
    assert.ok(!serializedPayloads.includes("abc1234"));
    assert.ok(!serializedPayloads.includes("deploy.prod"));
    assert.ok(!JSON.stringify(rawEntries).includes("abc1234"));

    // 2. Out-of-band operator approves via Passkey (agent is NOT running).
    const proof = signStepUpWebAuthnAssertion({
      challenge: capturedChallenge!,
      credentialId: "cred-work-1",
      privateKeyPem: passkeyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      rpId: "work.example.test",
      origin: "https://work.example.test",
      signCount: 2,
    });
    let privilegedRuns = 0;
    const receipt = await coordinator.resolveChallenge({
      challengeId: capturedChallenge!.challengeId,
      expectedScopeRevision: capturedChallenge!.scopeRevision,
      proof,
      executePrivileged: async () => {
        privilegedRuns += 1;
        return {
          rawOutputForDigest: "PROD_API_SECRET_TOKEN_NEVER_LEAK",
          redactedOutput: { deployed: true, env: "prod" },
        };
      },
    });
    assert.equal(privilegedRuns, 1);
    assert.equal(receipt.status, "approved");

    // 3. Deliver redacted receipt and replay frozen turn.
    await runner.deliverCallback("sess-frozen-1", capturedCallbackId!, receipt);
    const resumed = await runAgentBlindStepUpTurn(turnInput);
    assert.equal(resumed.status, "completed");
    if (resumed.status === "completed") {
      assert.equal(resumed.result.status, "approved");
      assert.equal(resumed.result.receipt?.decidedBy, "ops-owner");
      assert.equal(resumed.result.receipt?.proofKind, "passkey");
      const serialized = JSON.stringify(resumed.result);
      assert.ok(!serialized.includes("PROD_API_SECRET_TOKEN_NEVER_LEAK"));
      assert.ok(!serialized.includes(proof.signatureBase64Url));
      assert.ok(!serialized.includes(capturedCallbackId!));
    }

    // Tampered encrypted backing entry fails closed.
    const badRaw = rawStorage.list("sess-frozen-1");
    const wrapped = badRaw[0]!.payload as { __encryptedAtRest: { ciphertext: string } };
    wrapped.__encryptedAtRest.ciphertext = Buffer.from("corrupted").toString("base64");
    const tamperedStorage = new InMemoryPiDurableStorage();
    for (const e of badRaw) tamperedStorage.append("sess-frozen-1", e);
    const badEnc = new EncryptedPiDurableStorage(tamperedStorage, keyRing, "tenant-work");
    await assert.rejects(() => badEnc.list("sess-frozen-1"));
  });
});
