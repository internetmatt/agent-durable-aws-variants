# Technical Specification: Pi ↔ AWS Multi-Surface Durable Agent Factory

- **Date:** 2026-12-23
- **Status:** Active
- **Companion ADR:** [ADR 0001](../adr/0001-voice-to-slack-signed-approval-handoff-and-pi-aws-bridge.md)
- **Visual Atlas:** [architecture-catchup-atlas.html](../architecture-catchup-atlas.html)

## 1. Architecture Overview

The system separates **contracts** (`packages/contracts`), **portable translation seams** (`variants/10-pi-agent-durable-bridge`), **cloud/local runtimes** (`variants/01`–`09`, `infra/cdk`), and **interactive surface verification** (`examples/synthetic-surfaces-workbench`).

### 1.1 Contracts Spine (`packages/contracts`)
| Module | Responsibility | Status |
| :--- | :--- | :--- |
| `src/index.ts` | `HarnessHook`, `HarnessIntervention`, `DurableStepRunner`, `CheckpointStore`, `OutcomeReceipt` (`builder !== verifier`), `scoreTrajectory` | Shipped |
| `src/factory-adapters.ts` | `SlackApprovalGateway`, `verifySlackSignature`, `LinearIntakeCoordinator`, `SentryFactoryAdapter` | Shipped |
| `src/voice-realtime.ts` | `LocalRealtimeVoiceController` (PTT, backchannel ignore, 2-stage barge-in), `assertVoiceMutationBlocked` | Shipped |
| `src/enterprise-guardrails.ts` | Ed25519 signed audit envelopes, Managed MCP policy, Decider/Stash redaction | Shipped |
| `src/secret-provider.ts` | OpenBao / 1Password secret resolution contracts | Shipped |
| `src/multiplayer-rooms.ts` | Tailscale/VPN/loopback room admission, leases, independent verifier approvals | Shipped |
| `src/step-up-auth.ts` | 4-tier RBAC (`observe`, `work`, `operator`, `step_up_signed`), SSH/passkey/dual-party step-up | In Flight (uncommitted) |
| `src/patch-bus.ts` | `constrainAuthority` strictly monotonic trust-lattice cable forwarding | In Flight (uncommitted) |
| `src/encrypted-at-rest.ts` | AES-256-GCM envelope encryption + keyring rotation wrapper for `CheckpointStore` | In Flight (uncommitted) |

### 1.2 Six Translation Seams (`variants/10-pi-agent-durable-bridge`)
1. **Loop Seam (`src/pi-agent-adapter.ts`):** `translatePiMessagesToChatMessages` (`transformContext` → `convertToLlm`), `createPiAgentEventBridge` (`ToolTrajectorySpan[]` + `OtelCompatibleSpan[]`), `wrapHarnessAsPiAgent`.
2. **Durability Seam (`src/pi-durable-adapter.ts`):** `InMemoryPiDurableStorage`, `PiDurableReplayRunner` (write-ahead `step`/`wait`/`waitForCallback` replay), `PiDurableCheckpointStore` (350 KB `blobOffload` pointer).
3. **CodeMode Seam (`src/pi-codemode-adapter.ts`):** `createCodemodeToolHandler` wrapping `CodemodeSandbox` / `RemoteCodemodeSandbox` / AgentCore Code Interpreter with fail-closed `HarnessIntervention` checks on nested `tools.*` calls.
4. **Model Gateway Seam (`src/gateway-adapters.ts`):** `createLiteLLMModelAdapter` (tools + `tool_calls` + observability `metadata` + `x-litellm-response-cost`), `createOpenRouterModelAdapter`, `createColabModelAdapter`, `resolveModelAdapterFromEnv`.
5. **AgentCore Seam (`src/agentcore-adapters.ts`):** `createAgentCoreGatewayTools` (MCP JSON-RPC 2.0 `tools/list`, `tools/call`), `createAgentCoreCodeInterpreterSandbox`.
6. **Memory & Connector Seam (`src/memory-adapter.ts`, `src/connectors-adapter.ts`):**
   - `AgentMemoryPort`: `PiDurableMemoryStore` (tenant-isolated write-ahead log), `createProjectoMemoryAdapter`, `createAgentCoreMemoryAdapter`, `createMemoryRecallHook`, `createMemoryTools`.
   - Connectors: `createSlackConnector` (Block Kit + signed interactive webhooks), `createGitHubConnector` (draft-only PRs, zero merge methods), `createLinearConnector` (GraphQL + signed webhook dedupe), `createConnectorTools`.

## 2. Synchronized Seven-Surface Workbench (`examples/synthetic-surfaces-workbench`)

Binds strictly to `127.0.0.1:4899` (isolated from other local runtime ports). Broadcasts snapshots over SSE (`GET /api/events`).

| Surface | Capabilities |
| :--- | :--- |
| **Slack** | `#approvals`, `#ops-alerts`, `#eng-factory`; Block Kit cards; actor switcher (`ops-lead`, `sec-reviewer`, `untrusted-guest`); Forged HMAC toggle; Approve / Request Revision / Reject; inline thread replies; real `POST /api/slack/actions` webhook |
| **Discord** | `#agent-ops`, `#deployments`; colored embeds synced to run status; Approve/Reject buttons |
| **Projecto Web** | Loop/Spot composer; durable `PiDurableEntry` commit log proving `$0` step-1 replay; tool trajectory; scoped Memory Store viewer + editor |
| **Mobile** | iOS/Android push banner frame; tap-to-approve sheet; Mobile PTT hold |
| **Voice & Speech** | Preset selector (`conversational`, `patient`, `no-interrupt`); browser TTS/mic; test chips (`"um"`, `"yeah"`, `"wait stop now"`, `"approve deploy to prod"`); automatic **Voice → Slack/Mobile handoff** on blocked mutation |
| **Notifications** | Filterable severity feed (`approval`, `security`, `success`, `warning`, `info`) + mark-all-read |
| **Email** | 2-pane inbox (Daily 08:30 Digest, interactive Approval email, Draft PR Opened, TTL Timeout) |

## 3. Two-User Verification Matrix (`example-org/sandbox-exhibit`)

| Actor | Role | Linear (`factory-ready`) | Voice Mutation | Slack Approve | GitHub `main` Merge |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Operator** (`ops-lead`) | `admin` / `operator` | Allowed | Blocked → Slack handoff | **Allowed** (HMAC + allowlist) | **Manual human only** |
| **Sandbox Member** | non-operator `member` | Allowed (intake only) | Blocked → Slack handoff | **Denied** (`approver_not_allowed`) | **Denied** (branch protection) |

Sandbox repos:
- **GitHub target:** `example-org/sandbox-exhibit` (`studies/christmas-tree/index.html` — 3D ASCII Christmas Tree).
- **Companion scene branch:** `feat/christmas-tree-pixel-scene` (`libs/pixel-scenes/src/christmasTree.ts`).

## 4. Security Invariants

1. **No raw voice mutations:** `assertVoiceMutationBlocked("spoken_untrusted", ...)` always throws before any mutating tool executes.
2. **Signed human approval required:** `verifySlackSignature` checks HMAC-SHA256 + timestamp window (`±300s`), `approverAllowlist`, and immutable `scopeRevision`.
3. **Zero automated merge:** `createGitHubConnector` hardcodes `draft: true` and has no merge method.
4. **No secret leakage:** `resolveModelAdapterFromEnv` and connectors never log, return, or persist API keys or tokens in snapshots or memory entries.
5. **Tenant isolation:** `PiDurableMemoryStore` and `CheckpointStore` partition reads/writes strictly by `tenantId`.
6. **Crash-safe replay:** `PiDurableReplayRunner` commits every `step` and `callback_wait` write-ahead before returning or suspending.

## 5. Phased Roadmap & Acceptance Criteria

- **Phase 1 — Local Rehearsal (Ready Now):**
  - Run `examples/synthetic-surfaces-workbench` on `127.0.0.1:4899`.
  - Run `pnpm --filter @agent-durable/variant-10-pi-agent-durable-bridge smoke` across OpenRouter, Anthropic, Gemini, LiteLLM, or Colab.
- **Phase 2 — Live Sandbox Wiring (`example-org/sandbox-exhibit`):**
  - Commit `studies/christmas-tree/index.html` on `example-org/sandbox-exhibit` with branch protection on `main`.
  - Point Slack Interactivity → `POST /api/slack/actions` and Linear Webhook → `POST /api/webhooks/linear` via tunnel.
  - Execute the 2-user test (sandbox member creates `factory-ready` issue & gets blocked on Slack approve; Operator approves via signed Slack tap; Draft PR opens with Linear linkback).
- **Phase 3 — AWS CDK & AgentCore Deployment:**
  - Deploy `infra/cdk` stack (Lambda Durable Functions + DynamoDB/S3 + EventBridge).
  - Swap `PiDurableMemoryStore` → `createAgentCoreMemoryAdapter`, `CodemodeSandbox` → `createAgentCoreCodeInterpreterSandbox`, and tool defs → `createAgentCoreGatewayTools`.
- **Phase 4 — Step-Up & Production Hardening:**
  - Land `step-up-auth.ts`, `patch-bus.ts`, and `encrypted-at-rest.ts` contracts.
  - Enforce SSH/passkey step-up for `step_up_signed` actions and AES-256-GCM envelope encryption for stored checkpoints.
