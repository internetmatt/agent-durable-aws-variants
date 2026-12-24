import {
  evaluateActionPolicy,
  isEncryptedAtRestEnvelope,
  openPayloadAtRest,
  sealPayloadAtRest,
  type ActionActorContext,
  type ActionPolicyRule,
  type AgentBlindStepUpCoordinator,
  type AtRestKeyRing,
  type PatchBus,
  type StepUpChallenge,
  type StepUpReceipt,
} from "@agent-durable/contracts";
import type {
  PiDurableEntry,
  PiDurableInvokeResult,
  PiDurableReplayRunner,
  PiDurableStorageLike,
} from "./pi-durable-adapter.js";

function piEntryAad(tenantId: string, sessionId: string, entryId: string): string {
  return `pi-durable:${tenantId}:${sessionId}:${entryId}`;
}

/**
 * Wraps any `PiDurableStorageLike` append-only commit log so every committed entry
 * payload is sealed with AES-256-GCM at rest before reaching underlying storage.
 */
export class EncryptedPiDurableStorage implements PiDurableStorageLike {
  constructor(
    private readonly inner: PiDurableStorageLike,
    private readonly keyRing: AtRestKeyRing,
    private readonly tenantId: string,
  ) {}

  async append(sessionId: string, entry: PiDurableEntry): Promise<void> {
    const aad = piEntryAad(this.tenantId, sessionId, entry.id);
    const envelope = sealPayloadAtRest(entry.payload, aad, this.keyRing);
    await this.inner.append(sessionId, {
      ...entry,
      payload: { __encryptedAtRest: envelope },
    });
  }

  async list(sessionId: string): Promise<PiDurableEntry[]> {
    const entries = await this.inner.list(sessionId);
    return entries.map((entry) => {
      const container =
        typeof entry.payload === "object" && entry.payload !== null
          ? (entry.payload as Record<string, unknown>)
          : null;
      const envelope = container?.__encryptedAtRest;
      if (!isEncryptedAtRestEnvelope(envelope)) {
        throw new Error(`pi_durable_entry_not_encrypted:${entry.id}`);
      }
      const aad = piEntryAad(this.tenantId, sessionId, entry.id);
      const decrypted = openPayloadAtRest(envelope, aad, this.keyRing);
      return {
        ...entry,
        payload: decrypted,
      };
    });
  }
}

export interface AgentBlindStepUpTurnResult {
  readonly status: "allowed" | "denied" | "approved";
  readonly receipt?: StepUpReceipt;
  readonly reason?: string;
}

/**
 * Runs a single durable turn gated by 4-tier RBAC, ADR 0001 voice authority,
 * and agent-blind cryptographic step-up:
 * - On Tier-3 (or untrusted voice/external channel), mints a single-use challenge,
 *   optionally notifies an out-of-band `PatchBus`, and suspends via `waitForCallback()`.
 * - When the out-of-band operator signs with SSH key or Passkey and calls
 *   `runner.deliverCallback(sessionId, callbackId, redactedReceipt)`, replay resumes
 *   and returns ONLY the redacted `StepUpReceipt` (no signatures, tokens, or secrets).
 */
export async function runAgentBlindStepUpTurn(input: {
  readonly runner: PiDurableReplayRunner;
  readonly sessionId: string;
  readonly traceId: string;
  readonly turn: number;
  readonly action: string;
  readonly args: Record<string, unknown>;
  readonly actor: ActionActorContext;
  readonly rules: readonly ActionPolicyRule[];
  readonly coordinator: AgentBlindStepUpCoordinator;
  readonly patchBus?: PatchBus;
  readonly onChallengeMinted?: (challenge: StepUpChallenge, callbackId: string) => Promise<void> | void;
}): Promise<PiDurableInvokeResult<AgentBlindStepUpTurnResult>> {
  return input.runner.invoke(
    input.sessionId,
    async (turnEvent, ctx) => {
      const decision = await ctx.step(`policy:${turnEvent.action}:turn-${turnEvent.turn}`, () =>
        evaluateActionPolicy({
          rules: turnEvent.rules,
          action: turnEvent.action,
          actor: turnEvent.actor,
          args: turnEvent.args,
        }),
      );

      if (decision.decision === "allow") {
        return { status: "allowed" };
      }

      if (decision.decision === "deny") {
        return { status: "denied", reason: decision.reason };
      }

      const receipt = await ctx.waitForCallback<StepUpReceipt>(
        `step-up:${turnEvent.action}:turn-${turnEvent.turn}`,
        async (callbackId) => {
          const challenge = turnEvent.coordinator.mintChallenge({
            runId: turnEvent.sessionId,
            traceId: turnEvent.traceId,
            turn: turnEvent.turn,
            action: turnEvent.action,
            scopeRevision: decision.scopeRevision,
            requiredMode: decision.mode,
            requestedByActorId: turnEvent.actor.actorId,
            ttlSeconds: decision.ttlSeconds,
          });
          if (turnEvent.patchBus) {
            await turnEvent.patchBus.emit({
              sourceId: "step-up-gate",
              sourcePort: "challenge",
              payload: {
                callbackId,
                challengeId: challenge.challengeId,
                action: challenge.action,
                scopeRevision: challenge.scopeRevision,
                requiredMode: challenge.requiredMode,
                expiresAtEpochSec: challenge.expiresAtEpochSec,
              },
              authority: "operator_verified",
              actorId: turnEvent.actor.actorId,
              roles: turnEvent.actor.roles,
              traceId: turnEvent.traceId,
            });
          }
          await turnEvent.onChallengeMinted?.(challenge, callbackId);
        },
        { timeoutSeconds: decision.ttlSeconds },
      );

      if (receipt.status !== "approved") {
        return { status: "denied", receipt, reason: receipt.reason ?? `step_up_${receipt.status}` };
      }
      return { status: "approved", receipt };
    },
    input,
  );
}
