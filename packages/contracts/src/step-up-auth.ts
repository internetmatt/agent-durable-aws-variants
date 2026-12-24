import crypto from "node:crypto";
import {
  assertIndependentVerifier,
  computeScopeRevision,
  sha256Hex,
  type HarnessIntervention,
  type HarnessTurnContext,
  type InterventionDecision,
  type ToolCallRequest,
} from "./index.js";
import type { RoomRole } from "./multiplayer-rooms.js";
import type { VoiceAuthority } from "./voice-realtime.js";
import type { SignedAuditEnvelope } from "./enterprise-guardrails.js";

// ─── 1. 4-Tier RBAC + Untrusted-Channel Action Policy ────────────────────────

export type ActionPolicyTier = "observe" | "work" | "operator" | "step_up_signed";
export type ActionAuthority = VoiceAuthority | "operator_verified" | "external_untrusted";
export type StepUpMode = "ssh_key" | "passkey" | "either" | "dual_party";

export interface ActionPolicyRule {
  readonly actionPattern: string;
  readonly tier: ActionPolicyTier;
  readonly allowedRoles?: readonly RoomRole[];
  readonly allowUntrustedVoice?: boolean;
  readonly stepUpMode?: StepUpMode;
  readonly challengeTtlSeconds?: number;
}

export interface ActionActorContext {
  readonly actorId: string;
  readonly roles: readonly RoomRole[];
  readonly authority: ActionAuthority;
}

export type ActionPolicyDecision =
  | { readonly decision: "allow"; readonly tier: ActionPolicyTier; readonly scopeRevision: string }
  | { readonly decision: "deny"; readonly reason: string; readonly scopeRevision: string }
  | {
      readonly decision: "require_step_up";
      readonly tier: ActionPolicyTier;
      readonly mode: StepUpMode;
      readonly scopeRevision: string;
      readonly ttlSeconds: number;
      readonly reason: string;
    };

const DEFAULT_ROLES_BY_TIER: Record<ActionPolicyTier, readonly RoomRole[]> = {
  observe: ["observer", "reviewer", "contributor", "owner"],
  work: ["contributor", "reviewer", "owner"],
  operator: ["owner"],
  step_up_signed: ["owner"],
};

function matchesActionGlob(action: string, pattern: string): boolean {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(action);
}

function hasAnyRole(actorRoles: readonly RoomRole[], allowedRoles: readonly RoomRole[]): boolean {
  return actorRoles.some((role) => allowedRoles.includes(role));
}

export function evaluateActionPolicy(input: {
  rules: readonly ActionPolicyRule[];
  action: string;
  actor: ActionActorContext;
  args: Record<string, unknown>;
}): ActionPolicyDecision {
  const scopeRevision = computeScopeRevision(input.action, input.args);
  const rule = input.rules.find((r) => matchesActionGlob(input.action, r.actionPattern));
  if (!rule) {
    return {
      decision: "deny",
      reason: `no_matching_policy_rule:${input.action}`,
      scopeRevision,
    };
  }

  const allowedRoles = rule.allowedRoles ?? DEFAULT_ROLES_BY_TIER[rule.tier];
  if (!hasAnyRole(input.actor.roles, allowedRoles)) {
    return {
      decision: "deny",
      reason: `role_denied:${input.action}:tier=${rule.tier}`,
      scopeRevision,
    };
  }

  const ttlSeconds = rule.challengeTtlSeconds ?? 120;
  const mode = rule.stepUpMode ?? "either";
  const isUntrustedChannel =
    input.actor.authority === "spoken_untrusted" ||
    input.actor.authority === "external_untrusted";

  if (rule.tier === "step_up_signed") {
    return {
      decision: "require_step_up",
      tier: rule.tier,
      mode,
      scopeRevision,
      ttlSeconds,
      reason: `tier_requires_step_up:${input.action}`,
    };
  }

  if (isUntrustedChannel) {
    if (rule.tier === "observe" && rule.allowUntrustedVoice === true) {
      return { decision: "allow", tier: rule.tier, scopeRevision };
    }
    if (rule.tier === "operator") {
      return {
        decision: "require_step_up",
        tier: rule.tier,
        mode,
        scopeRevision,
        ttlSeconds,
        reason: `untrusted_authority_blocked:${input.actor.authority}:${input.action}`,
      };
    }
    if (rule.tier === "work" && rule.allowUntrustedVoice !== true) {
      return {
        decision: "require_step_up",
        tier: rule.tier,
        mode,
        scopeRevision,
        ttlSeconds,
        reason: `untrusted_authority_requires_step_up:${input.actor.authority}:${input.action}`,
      };
    }
  }

  return { decision: "allow", tier: rule.tier, scopeRevision };
}

// ─── 2. Canonical Step-Up Challenge & Crypto Verifiers (SSH / WebAuthn) ──────

export interface StepUpChallenge {
  readonly version: "agent-stepup-v1";
  readonly challengeId: string;
  readonly runId: string;
  readonly traceId: string;
  readonly turn: number;
  readonly action: string;
  readonly scopeRevision: string;
  readonly requiredMode: StepUpMode;
  readonly requestedByActorId: string;
  readonly issuedAtEpochSec: number;
  readonly expiresAtEpochSec: number;
}

export function canonicalStepUpMessage(challenge: StepUpChallenge): string {
  return [
    challenge.version,
    challenge.challengeId,
    challenge.runId,
    challenge.traceId,
    String(challenge.turn),
    challenge.action,
    challenge.scopeRevision,
    challenge.requiredMode,
    challenge.requestedByActorId,
    String(challenge.issuedAtEpochSec),
    String(challenge.expiresAtEpochSec),
  ].join("\n");
}

export interface SshAllowedSigner {
  readonly actorId: string;
  readonly keyId: string;
  readonly publicKeyPem: string;
  readonly roles: readonly RoomRole[];
  readonly allowedActions?: readonly string[];
}

export interface SshKeyStepUpProof {
  readonly kind: "ssh_key";
  readonly keyId: string;
  readonly actorId: string;
  readonly signatureBase64Url: string;
}

export function signStepUpChallengeEd25519(
  challenge: StepUpChallenge,
  privateKeyPem: string,
  keyId: string,
  actorId: string,
): SshKeyStepUpProof {
  const message = Buffer.from(canonicalStepUpMessage(challenge), "utf8");
  const signature = crypto.sign(null, message, crypto.createPrivateKey(privateKeyPem));
  return {
    kind: "ssh_key",
    keyId,
    actorId,
    signatureBase64Url: signature.toString("base64url"),
  };
}

export function verifySshKeyStepUpProof(
  challenge: StepUpChallenge,
  proof: SshKeyStepUpProof,
  allowedSigners: readonly SshAllowedSigner[],
): { ok: true; signer: SshAllowedSigner } | { ok: false; reason: string } {
  const signer = allowedSigners.find(
    (entry) => entry.actorId === proof.actorId && entry.keyId === proof.keyId,
  );
  if (!signer) {
    return { ok: false, reason: "ssh_signer_not_allowed" };
  }
  if (
    signer.allowedActions &&
    !signer.allowedActions.some((pattern) => matchesActionGlob(challenge.action, pattern))
  ) {
    return { ok: false, reason: "ssh_signer_action_denied" };
  }
  try {
    const message = Buffer.from(canonicalStepUpMessage(challenge), "utf8");
    const sig = Buffer.from(proof.signatureBase64Url, "base64url");
    if (sig.toString("base64url") !== proof.signatureBase64Url) {
      return { ok: false, reason: "ssh_signature_malformed" };
    }
    const pub = crypto.createPublicKey(signer.publicKeyPem);
    const valid = crypto.verify(null, message, pub, sig);
    return valid ? { ok: true, signer } : { ok: false, reason: "ssh_signature_invalid" };
  } catch {
    return { ok: false, reason: "ssh_signature_verify_error" };
  }
}

export interface WebAuthnRegisteredPasskey {
  readonly credentialId: string;
  readonly actorId: string;
  readonly publicKeyPem: string;
  readonly rpId: string;
  readonly allowedOrigins: readonly string[];
  readonly roles: readonly RoomRole[];
  signCount: number;
}

export interface WebAuthnStepUpProof {
  readonly kind: "passkey";
  readonly credentialId: string;
  readonly authenticatorDataBase64Url: string;
  readonly clientDataJsonBase64Url: string;
  readonly signatureBase64Url: string;
}

const WEBAUTHN_FLAG_UP = 0x01;
const WEBAUTHN_FLAG_UV = 0x04;

export function buildWebAuthnChallengeB64Url(challenge: StepUpChallenge): string {
  return crypto
    .createHash("sha256")
    .update(canonicalStepUpMessage(challenge), "utf8")
    .digest("base64url");
}

/**
 * Generates a real ECDSA P-256 WebAuthn assertion for testing or software authenticator flows.
 */
export function signStepUpWebAuthnAssertion(input: {
  challenge: StepUpChallenge;
  credentialId: string;
  privateKeyPem: string;
  rpId: string;
  origin: string;
  signCount: number;
  flags?: number;
}): WebAuthnStepUpProof {
  const rpIdHash = crypto.createHash("sha256").update(input.rpId, "utf8").digest();
  const flags = input.flags ?? (WEBAUTHN_FLAG_UP | WEBAUTHN_FLAG_UV);
  const counterBuf = Buffer.alloc(4);
  counterBuf.writeUInt32BE(input.signCount, 0);
  const authenticatorData = Buffer.concat([rpIdHash, Buffer.from([flags]), counterBuf]);

  const clientDataJson = Buffer.from(
    JSON.stringify({
      type: "webauthn.get",
      challenge: buildWebAuthnChallengeB64Url(input.challenge),
      origin: input.origin,
      crossOrigin: false,
    }),
    "utf8",
  );
  const clientDataHash = crypto.createHash("sha256").update(clientDataJson).digest();
  const signedPayload = Buffer.concat([authenticatorData, clientDataHash]);
  const signature = crypto.sign("sha256", signedPayload, crypto.createPrivateKey(input.privateKeyPem));

  return {
    kind: "passkey",
    credentialId: input.credentialId,
    authenticatorDataBase64Url: authenticatorData.toString("base64url"),
    clientDataJsonBase64Url: clientDataJson.toString("base64url"),
    signatureBase64Url: signature.toString("base64url"),
  };
}

export function verifyWebAuthnStepUpProof(
  challenge: StepUpChallenge,
  proof: WebAuthnStepUpProof,
  registry: readonly WebAuthnRegisteredPasskey[],
): { ok: true; passkey: WebAuthnRegisteredPasskey } | { ok: false; reason: string } {
  const passkey = registry.find((entry) => entry.credentialId === proof.credentialId);
  if (!passkey) {
    return { ok: false, reason: "passkey_not_registered" };
  }

  let clientData: { type?: unknown; challenge?: unknown; origin?: unknown };
  let clientDataRaw: Buffer;
  let authData: Buffer;
  let signature: Buffer;
  try {
    clientDataRaw = Buffer.from(proof.clientDataJsonBase64Url, "base64url");
    authData = Buffer.from(proof.authenticatorDataBase64Url, "base64url");
    signature = Buffer.from(proof.signatureBase64Url, "base64url");
    clientData = JSON.parse(clientDataRaw.toString("utf8")) as {
      type?: unknown;
      challenge?: unknown;
      origin?: unknown;
    };
  } catch {
    return { ok: false, reason: "passkey_payload_malformed" };
  }

  if (clientData.type !== "webauthn.get") {
    return { ok: false, reason: "passkey_invalid_type" };
  }
  if (typeof clientData.origin !== "string" || !passkey.allowedOrigins.includes(clientData.origin)) {
    return { ok: false, reason: "passkey_origin_denied" };
  }
  if (clientData.challenge !== buildWebAuthnChallengeB64Url(challenge)) {
    return { ok: false, reason: "passkey_challenge_mismatch" };
  }
  if (authData.length < 37) {
    return { ok: false, reason: "passkey_authdata_too_short" };
  }

  const expectedRpIdHash = crypto.createHash("sha256").update(passkey.rpId, "utf8").digest();
  if (!authData.subarray(0, 32).equals(expectedRpIdHash)) {
    return { ok: false, reason: "passkey_rpid_mismatch" };
  }
  const flags = authData[32]!;
  if ((flags & WEBAUTHN_FLAG_UP) === 0) {
    return { ok: false, reason: "passkey_user_presence_required" };
  }
  if ((flags & WEBAUTHN_FLAG_UV) === 0) {
    return { ok: false, reason: "passkey_user_verification_required" };
  }
  const newSignCount = authData.readUInt32BE(33);
  if (newSignCount <= passkey.signCount) {
    return { ok: false, reason: "passkey_signcount_replay" };
  }

  try {
    const clientDataHash = crypto.createHash("sha256").update(clientDataRaw).digest();
    const signedPayload = Buffer.concat([authData, clientDataHash]);
    const valid = crypto.verify(
      "sha256",
      signedPayload,
      crypto.createPublicKey(passkey.publicKeyPem),
      signature,
    );
    if (!valid) {
      return { ok: false, reason: "passkey_signature_invalid" };
    }
  } catch {
    return { ok: false, reason: "passkey_signature_verify_error" };
  }

  passkey.signCount = newSignCount;
  return { ok: true, passkey };
}

export type StepUpProof = SshKeyStepUpProof | WebAuthnStepUpProof;

// ─── 3. Agent-Blind Step-Up Coordinator & Redacted Receipt ───────────────────

export interface StepUpReceipt {
  readonly receiptId: string;
  readonly challengeId: string;
  readonly action: string;
  readonly scopeRevision: string;
  readonly status: "approved" | "denied" | "expired";
  readonly decidedBy?: string;
  readonly proofKind?: "ssh_key" | "passkey";
  readonly outputDigest?: string;
  readonly redactedOutput?: unknown;
  readonly auditVerifier?: string;
  readonly auditSignature?: string;
  readonly reason?: string;
}

export interface AuditSignerLike {
  readonly verifier: string;
  sign(fields: {
    revisionId: string;
    source: string;
    endpoint: string;
    body: string;
  }): SignedAuditEnvelope;
}

export interface AgentBlindStepUpCoordinatorOptions {
  readonly allowedSshSigners?: readonly SshAllowedSigner[];
  readonly registeredPasskeys?: readonly WebAuthnRegisteredPasskey[];
  readonly auditSigner?: AuditSignerLike;
  readonly nowEpochSec?: () => number;
}

export class AgentBlindStepUpCoordinator {
  private readonly pending = new Map<string, StepUpChallenge>();
  private readonly consumed = new Set<string>();
  private readonly allowedSshSigners: readonly SshAllowedSigner[];
  private readonly registeredPasskeys: readonly WebAuthnRegisteredPasskey[];
  private readonly auditSigner?: AuditSignerLike;
  private readonly nowEpochSec: () => number;

  constructor(options?: AgentBlindStepUpCoordinatorOptions) {
    this.allowedSshSigners = options?.allowedSshSigners ?? [];
    this.registeredPasskeys = options?.registeredPasskeys ?? [];
    this.auditSigner = options?.auditSigner;
    this.nowEpochSec = options?.nowEpochSec ?? (() => Math.floor(Date.now() / 1000));
  }

  mintChallenge(input: {
    runId: string;
    traceId: string;
    turn: number;
    action: string;
    scopeRevision: string;
    requiredMode: StepUpMode;
    requestedByActorId: string;
    ttlSeconds?: number;
    nowEpochSec?: number;
  }): StepUpChallenge {
    const issuedAtEpochSec = input.nowEpochSec ?? this.nowEpochSec();
    const ttlSeconds = input.ttlSeconds ?? 120;
    const challenge: StepUpChallenge = {
      version: "agent-stepup-v1",
      challengeId: crypto.randomBytes(32).toString("base64url"),
      runId: input.runId,
      traceId: input.traceId,
      turn: input.turn,
      action: input.action,
      scopeRevision: input.scopeRevision,
      requiredMode: input.requiredMode,
      requestedByActorId: input.requestedByActorId,
      issuedAtEpochSec,
      expiresAtEpochSec: issuedAtEpochSec + ttlSeconds,
    };
    this.pending.set(challenge.challengeId, challenge);
    return challenge;
  }

  async resolveChallenge(input: {
    challengeId: string;
    expectedScopeRevision: string;
    proof: StepUpProof;
    nowEpochSec?: number;
    executePrivileged?: () => Promise<{ redactedOutput?: unknown; rawOutputForDigest?: unknown }>;
  }): Promise<StepUpReceipt> {
    const receiptId = `rcpt_${crypto.randomBytes(12).toString("hex")}`;
    if (this.consumed.has(input.challengeId)) {
      return {
        receiptId,
        challengeId: input.challengeId,
        action: "unknown",
        scopeRevision: input.expectedScopeRevision,
        status: "denied",
        reason: "challenge_already_consumed",
      };
    }

    const challenge = this.pending.get(input.challengeId);
    if (!challenge) {
      return {
        receiptId,
        challengeId: input.challengeId,
        action: "unknown",
        scopeRevision: input.expectedScopeRevision,
        status: "denied",
        reason: "challenge_not_found",
      };
    }

    const now = input.nowEpochSec ?? this.nowEpochSec();
    if (now > challenge.expiresAtEpochSec) {
      this.consumed.add(input.challengeId);
      this.pending.delete(input.challengeId);
      return {
        receiptId,
        challengeId: challenge.challengeId,
        action: challenge.action,
        scopeRevision: challenge.scopeRevision,
        status: "expired",
        reason: "challenge_expired",
      };
    }

    if (input.expectedScopeRevision !== challenge.scopeRevision) {
      return {
        receiptId,
        challengeId: challenge.challengeId,
        action: challenge.action,
        scopeRevision: challenge.scopeRevision,
        status: "denied",
        reason: "scope_revision_mismatch",
      };
    }

    if (
      (challenge.requiredMode === "ssh_key" && input.proof.kind !== "ssh_key") ||
      (challenge.requiredMode === "passkey" && input.proof.kind !== "passkey")
    ) {
      return {
        receiptId,
        challengeId: challenge.challengeId,
        action: challenge.action,
        scopeRevision: challenge.scopeRevision,
        status: "denied",
        reason: `proof_mode_mismatch:required=${challenge.requiredMode}:got=${input.proof.kind}`,
      };
    }

    let decidedBy: string;
    if (input.proof.kind === "ssh_key") {
      const check = verifySshKeyStepUpProof(challenge, input.proof, this.allowedSshSigners);
      if (!check.ok) {
        return {
          receiptId,
          challengeId: challenge.challengeId,
          action: challenge.action,
          scopeRevision: challenge.scopeRevision,
          status: "denied",
          reason: check.reason,
        };
      }
      decidedBy = check.signer.actorId;
    } else {
      const check = verifyWebAuthnStepUpProof(challenge, input.proof, this.registeredPasskeys);
      if (!check.ok) {
        return {
          receiptId,
          challengeId: challenge.challengeId,
          action: challenge.action,
          scopeRevision: challenge.scopeRevision,
          status: "denied",
          reason: check.reason,
        };
      }
      decidedBy = check.passkey.actorId;
    }

    if (challenge.requiredMode === "dual_party") {
      try {
        assertIndependentVerifier({
          builder: challenge.requestedByActorId,
          verifier: decidedBy,
        });
      } catch {
        return {
          receiptId,
          challengeId: challenge.challengeId,
          action: challenge.action,
          scopeRevision: challenge.scopeRevision,
          status: "denied",
          reason: "dual_party_independent_verifier_required",
        };
      }
    }

    // Consume single-use nonce BEFORE executing privileged side-effect.
    this.consumed.add(challenge.challengeId);
    this.pending.delete(challenge.challengeId);

    const execResult = input.executePrivileged ? await input.executePrivileged() : undefined;
    const outputDigest =
      execResult?.rawOutputForDigest !== undefined
        ? sha256Hex(execResult.rawOutputForDigest)
        : execResult?.redactedOutput !== undefined
          ? sha256Hex(execResult.redactedOutput)
          : undefined;

    const auditEnvelope = this.auditSigner?.sign({
      revisionId: challenge.scopeRevision,
      source: "agent-blind-step-up",
      endpoint: challenge.action,
      body: JSON.stringify({
        receiptId,
        challengeId: challenge.challengeId,
        decidedBy,
        proofKind: input.proof.kind,
        outputDigest,
      }),
    });

    // Strictly redacted receipt returned to the resumed durable turn:
    // never includes raw signatures, private keys, callback tokens, or secrets.
    return {
      receiptId,
      challengeId: challenge.challengeId,
      action: challenge.action,
      scopeRevision: challenge.scopeRevision,
      status: "approved",
      decidedBy,
      proofKind: input.proof.kind,
      ...(outputDigest !== undefined ? { outputDigest } : {}),
      ...(execResult?.redactedOutput !== undefined ? { redactedOutput: execResult.redactedOutput } : {}),
      ...(auditEnvelope
        ? { auditVerifier: auditEnvelope.verifier, auditSignature: auditEnvelope.signature }
        : {}),
    };
  }
}

/**
 * HarnessIntervention adapter enforcing 4-tier RBAC, ADR 0001 voice authority,
 * and step-up escalation inside any AgentHarness / Pi / Strands loop.
 */
export function createStepUpHarnessIntervention(options: {
  readonly rules: readonly ActionPolicyRule[];
  readonly resolveActor: (ctx: HarnessTurnContext) => ActionActorContext;
  readonly coordinator?: AgentBlindStepUpCoordinator;
}): HarnessIntervention {
  return {
    name: "step-up-rbac-intervention",
    evaluateTool(ctx: HarnessTurnContext, req: ToolCallRequest): InterventionDecision {
      const actor = options.resolveActor(ctx);
      const outcome = evaluateActionPolicy({
        rules: options.rules,
        action: req.toolName,
        actor,
        args: req.args,
      });
      if (outcome.decision === "allow") {
        return { action: "allow" };
      }
      if (outcome.decision === "deny") {
        return { action: "deny", reason: outcome.reason };
      }
      options.coordinator?.mintChallenge({
        runId: ctx.sessionId,
        traceId: ctx.traceId,
        turn: ctx.turn,
        action: req.toolName,
        scopeRevision: outcome.scopeRevision,
        requiredMode: outcome.mode,
        requestedByActorId: actor.actorId,
        ttlSeconds: outcome.ttlSeconds,
      });
      return {
        action: "require_approval",
        approvalAction: req.toolName,
        prompt: `Step-up (${outcome.mode}) required for ${req.toolName} [${outcome.scopeRevision}]`,
        scopeRevision: outcome.scopeRevision,
        ttlSeconds: outcome.ttlSeconds,
      };
    },
  };
}
