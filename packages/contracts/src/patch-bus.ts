import { computeScopeRevision } from "./index.js";
import type { RoomRole } from "./multiplayer-rooms.js";
import {
  evaluateActionPolicy,
  type ActionAuthority,
  type ActionPolicyDecision,
  type ActionPolicyRule,
} from "./step-up-auth.js";

const AUTHORITY_RANK: Record<ActionAuthority, number> = {
  external_untrusted: 0,
  spoken_untrusted: 1,
  explicit_approved: 2,
  operator_verified: 3,
};

/**
 * Strictly monotonic trust lattice: forwarding across a patch cable can preserve
 * or downgrade authority, never elevate it.
 */
export function constrainAuthority(
  incoming: ActionAuthority,
  targetMax?: ActionAuthority,
): ActionAuthority {
  if (!targetMax) return incoming;
  return AUTHORITY_RANK[incoming] <= AUTHORITY_RANK[targetMax] ? incoming : targetMax;
}

export interface PatchCable {
  readonly cableId: string;
  readonly sourceId: string;
  readonly sourcePort: string;
  readonly targetId: string;
  readonly targetPort: string;
  readonly action?: string;
  readonly maxAuthority?: ActionAuthority;
}

export interface PatchEnvelope<T = unknown> {
  readonly cableId: string;
  readonly sourceId: string;
  readonly sourcePort: string;
  readonly targetId: string;
  readonly targetPort: string;
  readonly payload: T;
  readonly authority: ActionAuthority;
  readonly actorId: string;
  readonly roles: readonly RoomRole[];
  readonly traceId: string;
  readonly scopeRevision: string;
}

export type PatchHandler<T = unknown> = (envelope: PatchEnvelope<T>) => Promise<void> | void;

export interface PatchEmitResult {
  readonly delivered: Array<{ cableId: string; targetId: string; targetPort: string; authority: ActionAuthority; scopeRevision: string }>;
  readonly blocked: Array<{ cableId: string; targetId: string; targetPort: string; reason: string; scopeRevision: string }>;
  readonly stepUpRequired: Array<{
    cableId: string;
    targetId: string;
    targetPort: string;
    action: string;
    decision: Extract<ActionPolicyDecision, { decision: "require_step_up" }>;
  }>;
}

/**
 * Transport-agnostic typed patch panel routing bus.
 * Preserves taint authority across cables so voice/external triggers can never
 * bypass RBAC or step-up policies on downstream privileged nodes.
 */
export class PatchBus {
  private readonly cables = new Map<string, PatchCable>();
  private readonly handlers = new Map<string, PatchHandler[]>();

  private portKey(targetId: string, targetPort: string): string {
    return `${targetId}::${targetPort}`;
  }

  connect(cable: PatchCable): void {
    this.cables.set(cable.cableId, cable);
  }

  disconnect(cableId: string): boolean {
    return this.cables.delete(cableId);
  }

  listCables(): PatchCable[] {
    return [...this.cables.values()];
  }

  subscribe<T = unknown>(targetId: string, targetPort: string, handler: PatchHandler<T>): void {
    const key = this.portKey(targetId, targetPort);
    const existing = this.handlers.get(key) ?? [];
    existing.push(handler as PatchHandler);
    this.handlers.set(key, existing);
  }

  async emit<T = unknown>(input: {
    sourceId: string;
    sourcePort: string;
    payload: T;
    authority: ActionAuthority;
    actorId: string;
    roles: readonly RoomRole[];
    traceId: string;
    policyRules?: readonly ActionPolicyRule[];
  }): Promise<PatchEmitResult> {
    const delivered: PatchEmitResult["delivered"] = [];
    const blocked: PatchEmitResult["blocked"] = [];
    const stepUpRequired: PatchEmitResult["stepUpRequired"] = [];

    const matchingCables = [...this.cables.values()].filter(
      (cable) => cable.sourceId === input.sourceId && cable.sourcePort === input.sourcePort,
    );

    const payloadRecord =
      typeof input.payload === "object" && input.payload !== null && !Array.isArray(input.payload)
        ? (input.payload as Record<string, unknown>)
        : { value: input.payload };

    for (const cable of matchingCables) {
      const effectiveAuthority = constrainAuthority(input.authority, cable.maxAuthority);
      const scopeAction = cable.action ?? `patch.${cable.targetId}.${cable.targetPort}`;
      const scopeRevision = computeScopeRevision(scopeAction, payloadRecord);

      if (cable.action && input.policyRules) {
        const decision = evaluateActionPolicy({
          rules: input.policyRules,
          action: cable.action,
          actor: {
            actorId: input.actorId,
            roles: input.roles,
            authority: effectiveAuthority,
          },
          args: payloadRecord,
        });
        if (decision.decision === "deny") {
          blocked.push({
            cableId: cable.cableId,
            targetId: cable.targetId,
            targetPort: cable.targetPort,
            reason: decision.reason,
            scopeRevision: decision.scopeRevision,
          });
          continue;
        }
        if (decision.decision === "require_step_up") {
          stepUpRequired.push({
            cableId: cable.cableId,
            targetId: cable.targetId,
            targetPort: cable.targetPort,
            action: cable.action,
            decision,
          });
          continue;
        }
      }

      const envelope: PatchEnvelope<T> = {
        cableId: cable.cableId,
        sourceId: cable.sourceId,
        sourcePort: cable.sourcePort,
        targetId: cable.targetId,
        targetPort: cable.targetPort,
        payload: input.payload,
        authority: effectiveAuthority,
        actorId: input.actorId,
        roles: input.roles,
        traceId: input.traceId,
        scopeRevision,
      };

      const targetHandlers = this.handlers.get(this.portKey(cable.targetId, cable.targetPort)) ?? [];
      for (const handler of targetHandlers) {
        await handler(envelope);
      }
      delivered.push({
        cableId: cable.cableId,
        targetId: cable.targetId,
        targetPort: cable.targetPort,
        authority: effectiveAuthority,
        scopeRevision,
      });
    }

    return { delivered, blocked, stepUpRequired };
  }
}
