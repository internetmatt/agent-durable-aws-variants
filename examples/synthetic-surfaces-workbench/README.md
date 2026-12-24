# Synthetic Multi-Surface Interaction Workbench

Zero-dependency local web workbench to test and feel the exact synchronized UX across **Slack**, **Discord**, **Projecto Web**, **Mobile**, **Voice & Speech**, **Notifications**, and **Email**—powered directly by the real contracts in this repo:

- `SlackApprovalGateway` + `verifySlackSignature` (HMAC + allowlist + expiry sweep)
- `LinearIntakeCoordinator` (signed `factory-ready` webhook dedupe + linkback)
- `PiDurableReplayRunner` + `PiDurableCheckpointStore` (write-ahead commit log + `$0` replay of step 1)
- `LocalRealtimeVoiceController` + `assertVoiceMutationBlocked` (backchannel ignore, 2-stage barge-in, fail-closed spoken authority)

## Quick Start

```bash
pnpm --filter @agent-durable/example-synthetic-surfaces-workbench dev
# Opens on http://127.0.0.1:4899 (isolated from other local runtime ports)
```

Optional: pass `USE_LIVE_MODEL=1` alongside `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `LITELLM_BASE_URL`, or `COLAB_API_BASE_URL` to route non-guarded prompts through your live credit lane.

## Scenarios to Try

1. **New Deploy Run**: Click **New Deploy Run** in the toolbar — see one suspended durable run fan out simultaneously to Slack Block Kit, Discord Embed, Mobile Push, Email Approval, Notifications, and Voice announcement.
2. **Forged HMAC / Untrusted Actor**: Switch actor to `untrusted-guest` or enable **Simulate Forged HMAC** and click **Approve** — `SlackApprovalGateway` blocks it and logs a security alert in `#ops-alerts` while keeping the durable run suspended.
3. **Approve / Revise / Reject**: Click **Approve** as `ops-lead` from Slack, Discord, Mobile, or Email — `PiDurableReplayRunner` replays `model-iter-1` without re-execution and fans out the Draft PR email and thread reply.
4. **Voice Safety**: Start speaking, send `"yeah"` (ignored as backchannel), `"wait stop now"` (2-stage barge-in interrupt), and `"approve deploy to prod"` (`spoken_authority_blocked`).
5. **Linear Intake & Expiry Sweep**: Click **Linear `factory-ready` Webhook** or **Sweep Expired Approvals** to test intake deduplication and TTL timeout notifications.

## Verify

```bash
pnpm --filter @agent-durable/example-synthetic-surfaces-workbench test
```
