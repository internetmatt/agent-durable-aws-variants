import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  InMemorySecretProvider,
  MultiplayerRoomCoordinator,
  OnePasswordSecretProvider,
  VaultKv2SecretProvider,
  parseOnePasswordUri,
  type SecretProviderPort,
} from "../src/index.ts";

async function assertRoleSplitConformance(
  label: string,
  makeProvider: (role: "consumer-read" | "identity-reader" | "identity-writer") => SecretProviderPort,
) {
  const consumer = makeProvider("consumer-read");
  const idReader = makeProvider("identity-reader");
  const idWriter = makeProvider("identity-writer");

  // consumer-read: app allowed (with --only filtering), identities denied
  assert.deepEqual(await consumer.listKeys("app"), ["API_KEY", "WEBHOOK_SECRET"]);
  assert.deepEqual(await consumer.resolveScoped({ namespace: "app", only: ["API_KEY"] }), {
    API_KEY: "app-val-1",
  });
  await assert.rejects(() => consumer.listKeys("identities"), /secret_role_denied:consumer-read:read:identities/, label);

  // identity-reader: identities allowed, app denied
  assert.deepEqual(await idReader.listKeys("identities"), ["SIGNING_KEY"]);
  assert.deepEqual(await idReader.resolveScoped({ namespace: "identities", only: ["SIGNING_KEY"] }), {
    SIGNING_KEY: "id-val-1",
  });
  await assert.rejects(() => idReader.resolveScoped({ namespace: "app", only: ["API_KEY"] }), /secret_role_denied:identity-reader:read:app/, label);

  // identity-writer: reads denied, writes on identities allowed
  await assert.rejects(() => idWriter.listKeys("identities"), /secret_role_denied:identity-writer:read:identities/, label);
  await assert.rejects(() => idWriter.putSecret?.({ namespace: "app", key: "API_KEY", value: "x" }), /secret_role_denied:identity-writer:write:app/, label);
}

describe("Vault KV v2 & 1Password secret-provider parity", () => {
  it("parses strict op:// URIs and rejects malformed references", () => {
    assert.deepEqual(parseOnePasswordUri("op://WorkVault/McpHub/API_KEY"), {
      vault: "WorkVault",
      item: "McpHub",
      field: "API_KEY",
    });
    assert.throws(() => parseOnePasswordUri("https://example.test/secret"), /invalid_op_uri/);
    assert.throws(() => parseOnePasswordUri("op://VaultOnly/NoField"), /invalid_op_uri/);
  });

  it("enforces identical least-privilege role split across Vault KV v2, 1Password Connect, 1Password CLI, and memory", async () => {
    await assertRoleSplitConformance("memory", (role) =>
      new InMemorySecretProvider({
        role,
        app: { API_KEY: "app-val-1", WEBHOOK_SECRET: "app-val-2" },
        identities: { SIGNING_KEY: "id-val-1" },
      }),
    );

    await assertRoleSplitConformance("vault-kv2", (role) =>
      new VaultKv2SecretProvider({
        addr: "http://127.0.0.1:8200",
        token: "test-vault-token",
        role,
        fetchImpl: async (url) => ({
          ok: true,
          status: 200,
          async json() {
            if (url.endsWith("/identities")) {
              return { data: { data: { SIGNING_KEY: "id-val-1" } } };
            }
            return { data: { data: { API_KEY: "app-val-1", WEBHOOK_SECRET: "app-val-2" } } };
          },
        }),
      }),
    );

    await assertRoleSplitConformance("1password-connect", (role) =>
      new OnePasswordSecretProvider({
        mode: "connect",
        role,
        connectUrl: "http://127.0.0.1:8080",
        connectToken: "test-connect-token",
        vaults: {
          app: { vaultId: "v-app", itemId: "i-app" },
          identities: { vaultId: "v-id", itemId: "i-id" },
        },
        fetchImpl: async (url) => ({
          ok: true,
          status: 200,
          async json() {
            if (url.includes("/v-id/")) {
              return { fields: [{ label: "SIGNING_KEY", value: "id-val-1" }] };
            }
            return {
              fields: [
                { label: "API_KEY", value: "app-val-1" },
                { label: "WEBHOOK_SECRET", value: "app-val-2" },
              ],
            };
          },
        }),
      }),
    );

    await assertRoleSplitConformance("1password-cli", (role) =>
      new OnePasswordSecretProvider({
        mode: "cli",
        role,
        vaults: {
          app: { vault: "WorkApp", item: "Runtime" },
          identities: { vault: "WorkIds", item: "Signing" },
        },
        keyNames: {
          app: ["API_KEY", "WEBHOOK_SECRET"],
          identities: ["SIGNING_KEY"],
        },
        execOp: (args) => {
          const uri = args[1] ?? "";
          if (uri.endsWith("/API_KEY")) return "app-val-1\n";
          if (uri.endsWith("/WEBHOOK_SECRET")) return "app-val-2\n";
          if (uri.endsWith("/SIGNING_KEY")) return "id-val-1\n";
          throw new Error("unexpected_op_uri");
        },
      }),
    );
  });
});

describe("MultiplayerRoomCoordinator (Tailscale/VPN peer admission, leases, builder !== verifier)", () => {
  it("enforces network admission, lease exclusivity + expiry takeover, peer approval, and eviction", () => {
    const rooms = new MultiplayerRoomCoordinator();
    rooms.createRoom({
      roomId: "room-alpha",
      tenantId: "tenant-work",
      ownerUserId: "user-owner",
      policy: {
        allowedNetworks: ["tailscale", "vpn"],
        allowedPeerIds: ["peer-a", "peer-b", "peer-c"],
        requireIndependentVerifier: true,
      },
    });
    rooms.addMember({ roomId: "room-alpha", actorUserId: "user-owner", targetUserId: "user-dev", role: "contributor" });
    rooms.addMember({ roomId: "room-alpha", actorUserId: "user-owner", targetUserId: "user-rev", role: "reviewer" });
    rooms.addMember({ roomId: "room-alpha", actorUserId: "user-owner", targetUserId: "user-obs", role: "observer" });

    const devPeer = { network: "tailscale" as const, peerId: "peer-a", userId: "user-dev", deviceId: "dev-1" };
    const revPeer = { network: "vpn" as const, peerId: "peer-b", userId: "user-rev", deviceId: "dev-2" };
    const obsPeer = { network: "tailscale" as const, peerId: "peer-c", userId: "user-obs", deviceId: "dev-3" };

    // Loopback peer refused on tailscale/vpn-only room
    assert.equal(
      rooms.verifyPeerAdmission({
        roomId: "room-alpha",
        peer: { ...devPeer, network: "loopback" },
      }).allowed,
      false,
    );

    // Observer cannot claim
    assert.equal(
      rooms.claimTask({ roomId: "room-alpha", taskId: "t-1", peer: obsPeer, leaseSeconds: 60, nowEpochSeconds: 100 }).claimed,
      false,
    );

    // Concurrent claim race: exactly one winner, takeover allowed after lease expiry
    assert.equal(
      rooms.claimTask({ roomId: "room-alpha", taskId: "t-1", peer: devPeer, leaseSeconds: 60, nowEpochSeconds: 100 }).claimed,
      true,
    );
    assert.equal(
      rooms.claimTask({
        roomId: "room-alpha",
        taskId: "t-1",
        peer: { ...revPeer, userId: "user-owner" },
        leaseSeconds: 60,
        nowEpochSeconds: 120,
      }).claimed,
      false,
    );
    assert.equal(
      rooms.claimTask({
        roomId: "room-alpha",
        taskId: "t-1",
        peer: { ...revPeer, userId: "user-owner" },
        leaseSeconds: 60,
        nowEpochSeconds: 161,
      }).claimed,
      true,
    );

    // Spoken voice turn cannot propose mutating action
    assert.throws(
      () =>
        rooms.proposeAction({
          roomId: "room-alpha",
          proposalId: "prop-0",
          action: "deploy.staging",
          packet: { rev: "r1" },
          builderUserId: "user-dev",
          builderDeviceId: "dev-1",
          authority: "spoken_untrusted",
        }),
      /spoken_authority_blocked/,
    );

    // Independent verifier required (builder cannot self-approve even as owner)
    const prop = rooms.proposeAction({
      roomId: "room-alpha",
      proposalId: "prop-1",
      action: "deploy.staging",
      packet: { rev: "r1" },
      builderUserId: "user-owner",
      builderDeviceId: "dev-0",
    });
    const selfAttempt = rooms.approveProposal({
      roomId: "room-alpha",
      proposalId: "prop-1",
      verifierPeer: { ...revPeer, userId: "user-owner" },
      scopeRevision: prop.scopeRevision,
      decision: "approved",
    });
    assert.deepEqual(selfAttempt, { accepted: false, reason: "independent_verifier_required" });

    const peerApprove = rooms.approveProposal({
      roomId: "room-alpha",
      proposalId: "prop-1",
      verifierPeer: revPeer,
      scopeRevision: prop.scopeRevision,
      decision: "approved",
    });
    assert.equal(peerApprove.accepted, true);

    // Evicting member revokes admission immediately
    rooms.evictMember({ roomId: "room-alpha", actorUserId: "user-owner", targetUserId: "user-dev" });
    assert.equal(
      rooms.verifyPeerAdmission({ roomId: "room-alpha", peer: devPeer }).allowed,
      false,
    );
  });
});
