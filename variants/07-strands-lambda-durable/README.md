# Variant 07: Strands Harness + AWS Lambda Durable Functions (Combined)

Combines **Variant 01 (Strands Harness Hooks & Interventions)**, **Variant 02 (AWS Lambda Durable Functions)**, and **Variant 03 (DynamoDB + S3 Session Checkpoints)** into one cohesive Strands Durable execution loop:

- Every model turn runs inside `context.step("model-iter-N")` — zero duplicate model charges on replay.
- Every tool invocation runs inside `context.step("tool-iter-N-callId")` — side effects execute once.
- Any Strands `Intervention` returning `require_approval` suspends cleanly via `context.waitForCallback()` at zero idle compute cost.
- Final session state + ordered `ToolTrajectorySpan[]` persist to `CheckpointStore` (DynamoDB + S3 offload in AWS).

```bash
pnpm --filter @agent-durable/variant-07-strands-lambda-durable test
```
