# ADR 0001: Voice-to-Slack Signed Approval Handoff & Six-Seam Pi ↔ AWS Bridge

- **Status:** Accepted
- **Date:** 2026-12-23
- **Scope:** `@agent-durable/contracts`, `@agent-durable/variant-10-pi-agent-durable-bridge`, `@agent-durable/example-synthetic-surfaces-workbench`

## Context

We operate across two complementary ecosystems:

1. **Local / Pi substrate:** `@earendil-works/pi-agent-core`, `pi-durable`, `pi-codemode`, plus local credit/gateway lanes (OpenRouter, LiteLLM, Anthropic Claude, Google AI Studio, Colab GPU tunnels) and Projecto's unified memory and portal surfaces.
2. **Work / AWS durable runtime:** Strands Agents SDK (`variants/01`), AWS Lambda Durable Functions (`variants/02`, `variants/07`), DynamoDB + S3 checkpoint offload (`variants/03`, `variants/04`), and Amazon Bedrock AgentCore (Runtime, Gateway MCP, Code Interpreter, Memory).

In parallel, operators want hands-free triage and multi-surface interaction across **Slack**, **Discord**, **Projecto Web**, **Mobile**, **Voice & Speech**, **Notifications**, and **Email**—without letting speech-to-text, ambient audio, or non-operator accounts authorize mutating actions.

## Decision Drivers

1. **Fail-closed safety:** Raw spoken utterances must never approve deployments, merges, secret rotations, or destructive tool calls.
2. **Zero-rewrite portability:** Local Pi workflows and AWS Strands/Lambda Durable/AgentCore deployments must share one minimal contract spine with zero forced npm lock-in.
3. **Cost-efficient durability:** Suspended HITL waits must replay prior model/tool steps deterministically at `$0` compute and `$0` re-billing.
4. **Role separation:** Test runs must exercise both an **operator** identity and a **non-operator member** identity (e.g., sandbox member/chat user) on an isolated sandbox repository (`example-org/sandbox-exhibit`).
5. **Human-only merge invariant:** Automated connectors may open **draft** PRs only; no connector exposes merge authority.

## Decision

### 1. Monotonic Trust Lattice & Voice → Slack Handoff

All mutating actions follow a strictly monotonic trust lattice (`external_untrusted` → `spoken_untrusted` → `explicit_approved` → `operator_verified`). Forwarding across surfaces or patch cables may preserve or downgrade authority, never elevate it.

- **Voice prepares, Slack signs.** Any spoken turn requesting a mutating action carries `authority: "spoken_untrusted"` and is blocked fail-closed by `assertVoiceMutationBlocked`.
- Instead of silently failing, the runtime triggers a **Voice → Slack/Mobile handoff**: posting a signed-approval reminder to Slack `#approvals` and a Mobile push card pointing to the suspended `runId`.
- Authority upgrades to `explicit_approved` / `operator_verified` **only** after `SlackApprovalGateway.handleSignedSlackAction` validates:
  1. HMAC-SHA256 signature (`v0=...`) within replay timestamp window (`±300s`).
  2. `actorId` membership in `approverAllowlist`.
  3. Exact `action` and immutable `scopeRevision` match.
  4. Pending (non-expired, non-decided) state.

### 2. Six-Seam Pi ↔ `@agent-durable/contracts` ↔ AWS Translation Layer

`variants/10-pi-agent-durable-bridge` uses **structural TypeScript interfaces** (zero external `@earendil-works/*` or AWS SDK runtime dependencies) across six swappable seams:

1. **Loop Seam (`pi-agent-adapter.ts`):** `translatePiMessagesToChatMessages`, `createPiAgentEventBridge`, `wrapHarnessAsPiAgent`.
2. **Durability Seam (`pi-durable-adapter.ts`):** `InMemoryPiDurableStorage`, `PiDurableReplayRunner`, `PiDurableCheckpointStore` (350 KB `blobOffload` boundary).
3. **CodeMode Seam (`pi-codemode-adapter.ts`):** `createCodemodeToolHandler` enforcing fail-closed `HarnessIntervention` checks on nested `tools.*` calls while returning compact context summaries.
4. **Model Gateway Seam (`gateway-adapters.ts`):** `createLiteLLMModelAdapter`, `createOpenRouterModelAdapter`, `createColabModelAdapter`, `resolveModelAdapterFromEnv` (auto-detecting LiteLLM, OpenRouter, Anthropic, Gemini, Colab).
5. **AgentCore Seam (`agentcore-adapters.ts`):** `createAgentCoreGatewayTools` (MCP JSON-RPC 2.0) and `createAgentCoreCodeInterpreterSandbox` (`PiCodemodeSandboxLike` swap).
6. **Memory & Connector Seam (`memory-adapter.ts`, `connectors-adapter.ts`):** `AgentMemoryPort` (`PiDurableMemoryStore`, Projecto unified memory, AgentCore Memory) plus `createSlackConnector`, draft-only `createGitHubConnector`, and `createLinearConnector`.

### 3. Zero-Merge Draft-PR Invariant

`createGitHubConnector` hardcodes `draft: true` on `openDraftPr` and deliberately exposes **no** merge methods or endpoints. `findExistingPrByBranch` reconciles deterministic `iggy/<traceId>` branches so crashes after PR creation never open duplicate PRs.

### 4. Two-User Verification Matrix

End-to-end tests pair:
- **User 1 — Operator (`admin` / `operator`):** on `SLACK_APPROVER_ALLOWLIST`, sole merge authority.
- **User 2 — Sandbox Member / Chat User (non-operator):** can browse, chat, and label Linear intake issues (`factory-ready`), but is rejected with `approver_not_allowed` on Slack approvals and `403 operator_role_required` on runtime operator routes.

Target sandbox repo: `example-org/sandbox-exhibit` (3D ASCII Christmas Tree study at `studies/christmas-tree/index.html`).

## Consequences

- **Positive:** Teams can rehearse real signed Slack/Linear/GitHub/Voice/Mobile/Email UX offline in `examples/synthetic-surfaces-workbench`, smoke-test with existing credit lanes (`openrouter`, `anthropic`, `gemini`, `litellm`, `colab`), and deploy to AWS Strands / Lambda Durable / AgentCore with zero business-logic rewrites.
- **Trade-off:** Hands-free approvals require one physical tap (desktop, mobile push, or Watch) to obtain HMAC-signed human authority—intentionally prioritizing security over fully verbal execution.
- **Follow-on:** Uncommitted contracts (`step-up-auth.ts`, `patch-bus.ts`, `encrypted-at-rest.ts`) will layer passkey/SSH step-up signing and AES-256-GCM at-rest encryption onto this exact seam once landed.

## Verification References

- `variants/10-pi-agent-durable-bridge/tests/pi-bridge.test.ts`
- `variants/10-pi-agent-durable-bridge/tests/gateway-agentcore.test.ts`
- `variants/10-pi-agent-durable-bridge/tests/memory-connectors.test.ts`
- `examples/synthetic-surfaces-workbench/tests/workbench.test.ts`
