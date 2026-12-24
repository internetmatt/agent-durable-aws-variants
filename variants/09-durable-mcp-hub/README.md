# Variant 09: Durable MCP 2.0 Hub

Single Streamable HTTP + JSON-RPC 2.0 control plane (`2025-06-18`) for devices, nodes, fleets, users, entities, and agent harnesses (**Claude Code**, **`pi`**, **OpenShell**, and **Strands Harness / Stash / Decider**).

## Security & Durability Model

1. **OAuth 2.1 Device Code + Browser-Session Attenuation:** Devices authenticate via `/oauth/device/code` -> `/auth/device?code=...` approved in the operator's browser session. Minted tokens are the strict intersection of `requested ∩ granted ∩ browserSession ∩ installationCeiling` and can be revoked immediately by `deviceId` or `tokenId`.
2. **Zero Raw Downstream Secrets:** Devices hold only their revocable MCP session token. Provider/AWS/GitHub secrets stay behind the hub/credential proxy.
3. **Cross-Harness Durable State:** Checkpoints >350 KB auto-offload to gzip blob storage (swap `InMemoryBlobCheckpointStore` with the DynamoDB + S3 adapter from Variants `03`/`04`).
4. **Strands Stash & Decider:** `files://` resources expose redacted progressive-disclosure previews (`buildStashMountEntry`). `decider.classify` enforces System-1 confidence thresholds and escalates high-risk or low-confidence actions to `approval.request`.
5. **Tamper-Evident Audit:** Every tool/resource access produces an Ed25519-signed envelope (`verifyEd25519AuditEnvelope`) derived with a domain-separated seed.

## Client Integration Snippets

### Claude Code (`.mcp.json`)

```json
{
  "mcpServers": {
    "durable-mcp-hub": {
      "type": "http",
      "url": "https://<your-mcp-hub>/mcp",
      "headers": {
        "Authorization": "Bearer ${MCP_SESSION_TOKEN}"
      }
    }
  }
}
```

### Strands Stash (`stash.toml`)

```toml
mount_point = "/tmp/agent-context"
harnesses = ["claude", "codex"]

[extraction]
enabled = true
```

### `pi` Harness

Attach `@agent-durable/variant-09-durable-mcp-hub` as a Streamable HTTP MCP transport in `packages/mcp` and mirror durable session snapshots through `state.save_checkpoint` / `state.load_checkpoint`.

### OpenShell (`managed-mcp-policy`)

Pin `protocol: "mcp"`, `strict_tool_names: true`, `versions: ["2025-06-18"]`, and explicit `(method, toolGlob)` allowlists matching the session token's attenuated grants.
