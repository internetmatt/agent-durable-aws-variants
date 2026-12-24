// Multiplayer agent & human room coordinator over Tailscale, VPN, or loopback.
// Enforces peer admission, atomic task lease claims, spoken-authority blocks,
// and cross-user builder !== verifier approvals.

import { computeScopeRevision } from "./index.js";
import { assertVoiceMutationBlocked, type VoiceAuthority } from "./voice-realtime.js";

export type PeerNetworkKind = "tailscale" | "vpn" | "loopback";
export type RoomRole = "owner" | "contributor" | "reviewer" | "observer";

export interface PeerIdentity {
  readonly network: PeerNetworkKind;
  readonly peerId: string;
  readonly userId: string;
  readonly deviceId: string;
}

export interface MultiplayerRoomPolicy {
  readonly allowedNetworks: readonly PeerNetworkKind[];
  readonly allowedPeerIds?: readonly string[];
  readonly requireIndependentVerifier: true;
}

export interface TaskLeaseRecord {
  readonly roomId: string;
  readonly taskId: string;
  readonly claimedByUserId: string;
  readonly claimedByDeviceId: string;
  readonly claimedByPeerId: string;
  readonly expiresAtEpochSeconds: number;
}

export interface RoomActionProposal {
  readonly roomId: string;
  readonly proposalId: string;
  readonly action: string;
  readonly scopeRevision: string;
  readonly builderUserId: string;
  readonly builderDeviceId: string;
  status: "pending" | "approved" | "rejected";
  decidedByUserId?: string;
}

interface RoomState {
  readonly roomId: string;
  readonly tenantId: string;
  readonly policy: MultiplayerRoomPolicy;
  readonly members: Map<string, RoomRole>;
  readonly evictedUsers: Set<string>;
  readonly leases: Map<string, TaskLeaseRecord>;
  readonly proposals: Map<string, RoomActionProposal>;
}

export class MultiplayerRoomCoordinator {
  private readonly rooms = new Map<string, RoomState>();

  private requireRoom(roomId: string): RoomState {
    const room = this.rooms.get(roomId);
    if (!room) {
      throw new Error(`room_not_found:${roomId}`);
    }
    return room;
  }

  createRoom(input: {
    roomId: string;
    tenantId: string;
    ownerUserId: string;
    policy: MultiplayerRoomPolicy;
  }): { roomId: string; tenantId: string; ownerUserId: string } {
    if (this.rooms.has(input.roomId)) {
      throw new Error(`room_already_exists:${input.roomId}`);
    }
    const members = new Map<string, RoomRole>([[input.ownerUserId, "owner"]]);
    this.rooms.set(input.roomId, {
      roomId: input.roomId,
      tenantId: input.tenantId,
      policy: input.policy,
      members,
      evictedUsers: new Set(),
      leases: new Map(),
      proposals: new Map(),
    });
    return { roomId: input.roomId, tenantId: input.tenantId, ownerUserId: input.ownerUserId };
  }

  addMember(input: {
    roomId: string;
    actorUserId: string;
    targetUserId: string;
    role: RoomRole;
  }): { roomId: string; targetUserId: string; role: RoomRole } {
    const room = this.requireRoom(input.roomId);
    if (room.members.get(input.actorUserId) !== "owner") {
      throw new Error("room_owner_required");
    }
    room.evictedUsers.delete(input.targetUserId);
    room.members.set(input.targetUserId, input.role);
    return { roomId: input.roomId, targetUserId: input.targetUserId, role: input.role };
  }

  evictMember(input: { roomId: string; actorUserId: string; targetUserId: string }): void {
    const room = this.requireRoom(input.roomId);
    if (room.members.get(input.actorUserId) !== "owner") {
      throw new Error("room_owner_required");
    }
    if (input.targetUserId === input.actorUserId) {
      throw new Error("cannot_evict_room_owner");
    }
    room.members.delete(input.targetUserId);
    room.evictedUsers.add(input.targetUserId);
  }

  verifyPeerAdmission(input: {
    roomId: string;
    peer: PeerIdentity;
  }): { allowed: true; role: RoomRole } | { allowed: false; reason: string } {
    const room = this.rooms.get(input.roomId);
    if (!room) {
      return { allowed: false, reason: "room_not_found" };
    }
    if (room.evictedUsers.has(input.peer.userId)) {
      return { allowed: false, reason: "member_evicted" };
    }
    const role = room.members.get(input.peer.userId);
    if (!role) {
      return { allowed: false, reason: "not_a_room_member" };
    }
    if (!room.policy.allowedNetworks.includes(input.peer.network)) {
      return { allowed: false, reason: `network_not_allowed:${input.peer.network}` };
    }
    if (room.policy.allowedPeerIds && !room.policy.allowedPeerIds.includes(input.peer.peerId)) {
      return { allowed: false, reason: `peer_not_allowlisted:${input.peer.peerId}` };
    }
    return { allowed: true, role };
  }

  claimTask(input: {
    roomId: string;
    taskId: string;
    peer: PeerIdentity;
    leaseSeconds: number;
    nowEpochSeconds: number;
  }): { claimed: true; lease: TaskLeaseRecord } | { claimed: false; reason: string } {
    const admission = this.verifyPeerAdmission({ roomId: input.roomId, peer: input.peer });
    if (!admission.allowed) {
      return { claimed: false, reason: admission.reason };
    }
    if (admission.role !== "owner" && admission.role !== "contributor") {
      return { claimed: false, reason: `role_cannot_claim:${admission.role}` };
    }
    const room = this.requireRoom(input.roomId);
    const active = room.leases.get(input.taskId);
    if (active && input.nowEpochSeconds < active.expiresAtEpochSeconds) {
      return {
        claimed: false,
        reason: `lease_held_by:${active.claimedByUserId}:${active.claimedByDeviceId}`,
      };
    }
    const lease: TaskLeaseRecord = {
      roomId: input.roomId,
      taskId: input.taskId,
      claimedByUserId: input.peer.userId,
      claimedByDeviceId: input.peer.deviceId,
      claimedByPeerId: input.peer.peerId,
      expiresAtEpochSeconds: input.nowEpochSeconds + input.leaseSeconds,
    };
    room.leases.set(input.taskId, lease);
    return { claimed: true, lease };
  }

  releaseTask(input: {
    roomId: string;
    taskId: string;
    peer: PeerIdentity;
  }): { released: boolean; reason?: string } {
    const admission = this.verifyPeerAdmission({ roomId: input.roomId, peer: input.peer });
    if (!admission.allowed) {
      return { released: false, reason: admission.reason };
    }
    const room = this.requireRoom(input.roomId);
    const active = room.leases.get(input.taskId);
    if (!active) {
      return { released: false, reason: "lease_not_found" };
    }
    if (active.claimedByUserId !== input.peer.userId && admission.role !== "owner") {
      return { released: false, reason: "not_lease_holder" };
    }
    room.leases.delete(input.taskId);
    return { released: true };
  }

  proposeAction(input: {
    roomId: string;
    proposalId: string;
    action: string;
    packet: Record<string, unknown>;
    builderUserId: string;
    builderDeviceId: string;
    authority?: VoiceAuthority;
  }): RoomActionProposal {
    const room = this.requireRoom(input.roomId);
    if (!room.members.has(input.builderUserId)) {
      throw new Error("not_a_room_member");
    }
    if (input.authority === "spoken_untrusted") {
      assertVoiceMutationBlocked("spoken_untrusted", input.action);
    }
    const scopeRevision = computeScopeRevision(input.action, input.packet);
    const proposal: RoomActionProposal = {
      roomId: input.roomId,
      proposalId: input.proposalId,
      action: input.action,
      scopeRevision,
      builderUserId: input.builderUserId,
      builderDeviceId: input.builderDeviceId,
      status: "pending",
    };
    room.proposals.set(input.proposalId, proposal);
    return { ...proposal };
  }

  approveProposal(input: {
    roomId: string;
    proposalId: string;
    verifierPeer: PeerIdentity;
    scopeRevision: string;
    decision: "approved" | "rejected";
  }): { accepted: true; proposal: RoomActionProposal } | { accepted: false; reason: string } {
    const admission = this.verifyPeerAdmission({ roomId: input.roomId, peer: input.verifierPeer });
    if (!admission.allowed) {
      return { accepted: false, reason: admission.reason };
    }
    if (admission.role !== "owner" && admission.role !== "reviewer") {
      return { accepted: false, reason: `role_cannot_approve:${admission.role}` };
    }
    const room = this.requireRoom(input.roomId);
    const proposal = room.proposals.get(input.proposalId);
    if (!proposal) {
      return { accepted: false, reason: "proposal_not_found" };
    }
    if (proposal.status !== "pending") {
      return { accepted: false, reason: `proposal_already_${proposal.status}` };
    }
    if (proposal.scopeRevision !== input.scopeRevision) {
      return { accepted: false, reason: "scope_revision_mismatch" };
    }
    if (
      room.policy.requireIndependentVerifier &&
      input.verifierPeer.userId.trim().toLowerCase() === proposal.builderUserId.trim().toLowerCase()
    ) {
      return { accepted: false, reason: "independent_verifier_required" };
    }
    proposal.status = input.decision;
    proposal.decidedByUserId = input.verifierPeer.userId;
    return { accepted: true, proposal: { ...proposal } };
  }
}
