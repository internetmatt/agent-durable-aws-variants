# Portable Agent Contracts (`packages/contracts`)

All six AWS variants and the local adversarial example implement the same minimal set of domain interfaces so local runtimes and AWS deployments share identical semantics.

## 1. Harness Primitives (`AgentHarness`)
- **`HarnessHook` (observe-only):** Runs at lifecycle boundaries (`beforeModel`, `afterModel`, `beforeTool`, `afterTool`, `onTurnComplete`). Hooks never block or mutate authorization decisions; they emit ordered spans, metrics, and audit events.
- **`HarnessIntervention` (control / guardrails):** Runs before model or tool execution (`allow`, `deny`, `steer`, or `require_approval`). Enforces human-in-the-loop (HITL) approvals, consent policies, and token/USD budget limits.
- **`ToolTrajectorySpan`:** Ordered record of every tool invocation (`index`, `toolName`, `status`, `durationMs`, `inputHash`, `outputHash`). Recording an ordered sequence — rather than just a per-turn count — enables exact, in-order, and any-order `TrajectoryEvaluator` grading.

## 2. Durable Execution (`DurableStepRunner`)
- **`step(name, fn)`:** Memoized unit of work. On crash or replay after suspension, completed steps return their checkpointed output without re-executing side effects.
- **`wait(name, durationMs)`:** Suspends execution for a wall-clock duration without holding compute open.
- **`waitForCallback(name, submitter, options)`:** Creates a durable callback handle (`callbackId`), runs the submitter inside a checkpointed step to notify an external approval/webhook system, and suspends until a success or failure callback arrives.

## 3. State & Blob Offload (`CheckpointStore`)
- Stores compact metadata and checkpoints (<350 KB) in a fast key-value store (SQLite locally, DynamoDB on AWS).
- Automatically compresses (gzip) and offloads payloads exceeding the size threshold to blob storage (local content-addressed files or Amazon S3), storing only a content pointer + digest in the primary record.
- Supports TTL expiration, multi-tenant key prefixes (`tenantId`), and revision history for time-travel replay.

## 4. Evals & Outcome Ledger (`OutcomeReceipt`, `EvalCase`)
- **`OutcomeReceipt`:** Enforces independent verification (`builder !== verifier`), capturing `taskClass`, `harness`, `model`, `passedFirstTry`, `accepted`, `tokens`, `costUsd`, and `latencyMs`.
- **`EvalCase` & `TrajectoryExpectation`:** Portable JSONL dataset row supporting deterministic output assertions plus expected tool trajectories (`exact`, `in_order`, or `any_order`).
