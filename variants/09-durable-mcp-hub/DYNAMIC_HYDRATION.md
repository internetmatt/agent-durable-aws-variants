# Cross-App Dynamic Hydration via MCP 2.0

Every desktop, web, mobile, and CLI surface hydrates its live capabilities dynamically from one MCP 2.0 Hub (`2025-06-18`) instead of baking static tool lists, credentials, or skills into app binaries.

## Canonical 5-Step Hydration Protocol

1. **Authenticate (Device Code -> Browser Session):**
   - App calls `POST /oauth/device/code` with `(principalKind, principalId, deviceId, requestedTools, requestedResourcePrefixes)`.
   - Operator approves the device code in their browser session.
   - Hub mints a short-lived, revocable session token strictly bounded to `requested ∩ granted ∩ browserSession ∩ installationCeiling`.
2. **Initialize & Verify Audit Anchor:**
   - App calls JSON-RPC `initialize` on `POST /mcp` with `Authorization: Bearer <sessionToken>`.
   - Captures `protocolVersion` and the hub's Ed25519 `auditVerifier` public key.
3. **Discover Authorized Tools & Resources:**
   - App calls `tools/list` and `resources/list`.
   - Only capabilities inside the attenuated token scope and Managed MCP policy are rendered or callable.
4. **Hydrate Skills, Durable Scenarios, and Progressive-Disclosure Files:**
   - App reads `skills://index`, `scenarios://index`, and tenant-scoped `files://<tenant>/<workspace>/*` (redacted Stash previews).
   - If a narrowed token returns `-32003` for an index outside its scope, the app gracefully hydrates the empty slice instead of failing startup.
5. **Resume Shared Durable State & Enforce Spoken-Authority Waterline:**
   - App calls `resources/read` on `state://<tenant>/<sessionId>/latest` to resume work started in any other surface.
   - Mutating calls (`files.write_artifact`, `pipeline.run` for `deploy`/`runtime_verify`, `approval.decide`) fail closed client-side and server-side when `authority` is `spoken_untrusted`.

## Surface Mapping

| Surface | Adapter / Entry Point | Hydration Target |
|---|---|---|
| `Spot.app` (macOS/iOS) | `IggyAppleCore/McpDynamicHydrationClient.swift` | Tools, skills, durable scenarios, state resume, voice PTT/barge-in |
| `Pi Roam` (desktop/web) | `apps/roam/plugins/durable-factory/` | Same MCP client + scenario/Maestro/pipeline/voice state |
| `pi` CLI | `.pi/extensions/durable-factory-voice.ts` | `/mcp-login`, `/scenarios`, `/groom`, `/maestro`, `/pipeline`, `/voice`, `/ptt`, `/barge-in` |
| `Claude Code` | `.mcp.json` (`type: "http"`) | Streamable HTTP `/mcp` with attenuated bearer token |
| `OpenShell` | `managed-mcp-policy` | Pinned version, `strictToolNames: true`, explicit tool globs |
| Mobile shells | Device-code flow + `maestroReport` | Attenuated token + `uiProofOnly: true` receipts |

## Re-Hydration & Revocation

- Revoking a `deviceId` or `tokenId` in the browser immediately causes the next `/mcp` call to return `-32001` (HTTP 401/JSON-RPC error), clearing cached hydrated capabilities on the client.
- No raw AWS, GitHub, Slack, Linear, Sentry, or LLM provider keys ever leave the server-side Credential Proxy.
