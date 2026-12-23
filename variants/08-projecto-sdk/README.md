# Variant 08: Using Projecto as an SDK (TypeScript)

Treats a Projecto runtime (and `@projecto/core` subpath exports `./client`, `./sessions`, `./memory`, `./hooks`, `./local`) as a programmable SDK implementing the exact same `@agent-durable/contracts`:

1. **Pure Projecto SDK mode (no AWS):** Wire `AgentHarness` with `ProjectoSupplyChainHook` and `ProjectoCheckpointStore` to stream metadata-only ordered tool spans, manage checkpoints, and record `OutcomeReceipt`s (`builder !== verifier`).
2. **Optional AWS Durable + Projecto SDK bridge:** Run durable compute and zero-idle suspension on AWS Lambda Durable Functions (`variants/07-strands-lambda-durable`), while calling Projecto as an SDK (`createProjectoApprovalNotifier`, `ProjectoSupplyChainHook`, `recordOutcomeReceipt`) so approvals and traces land in Projecto's control plane.

```bash
pnpm --filter @agent-durable/variant-08-projecto-sdk test
```
