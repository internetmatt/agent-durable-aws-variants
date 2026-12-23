# Variant 01: Strands Harness SDK Pattern (TypeScript)

Demonstrates the **Strands Harness SDK** architectural split:

- **Hooks (`HarnessHook`)**: Observe-only telemetry (`beforeModel`, `afterModel`, `beforeTool`, `afterTool`, `onTurnComplete`). Emits ordered `ToolTrajectorySpan` records so downstream evaluators can score tool sequences (`exact`, `in_order`, `any_order`).
- **Interventions (`HarnessIntervention`)**: Active runtime control (`allow`, `deny`, `steer`, `require_approval`) for HITL approvals and per-session token/USD budget guardrails.

Pair this directly with [`strands-agents/harness-sdk`](https://github.com/strands-agents/harness-sdk) (`harness-ts` / `strands-ts`) when wiring Bedrock or OpenAI-compatible model providers and MCP tool clients.

```bash
pnpm --filter @agent-durable/variant-01-strands-harness test
```
