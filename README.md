# agent-durable-aws-variants

Provider-agnostic contracts and runnable **AWS durable agent execution variants** mapped 1:1 from a local multi-harness runtime (loop runner, DAG flow engine, HITL approvals, thread checkpoints, trace spans, and batch evals) to AWS serverless and open-source Strands / LangGraph / Temporal primitives.

## Quick Selection Guide

- **Use AWS Lambda Durable Functions (`variants/02-lambda-durable-loop`)** when you want native TypeScript/Python loops, zero idle wait billing (up to 1 year on async executions), and built-in step checkpoint/replay (`context.step()`, `context.wait()`, `context.waitForCallback()`) without stitching together queues and state machines.
- **Use DynamoDB + S3 Storage Backends (`variants/03-strands-dynamodb-storage`, `variants/04-langgraph-dynamodb-saver`)** when your agent framework already manages the loop (Strands or LangGraph) and you need durable session snapshots, blob offload (>350 KB to S3), TTL, multi-tenant prefixes, and time-travel resumption.
- **Use Strands Harness SDK (`variants/01-strands-harness-sdk`)** when you want explicit, modular **Hooks** (observe) and **Interventions** (gate/pause/steer) around a model-agnostic loop with MCP tool support.
- **Use Strands Evals (`variants/05-strands-evals-optimizer`)** when you want deterministic + LLM-as-judge evaluators, ordered **TrajectoryEvaluator** scoring, multi-turn simulation, and automated **Harness Optimization** under token/cost budgets.
- **Use Temporal on Bedrock AgentCore (`variants/06-temporal-agentcore-preview`)** when you specifically want Temporal workflow/activity semantics hosted on AgentCore Runtime *(note: Temporal documents AgentCore Runtime support as pre-release)*.
- **Use Pi ↔ AWS Translation Bridge (`variants/10-pi-agent-durable-bridge`)** when you want zero-dependency structural adapters bridging `@earendil-works/pi-agent-core`, `pi-durable`, and `pi-codemode` directly onto `@agent-durable/contracts`, Strands, Lambda Durable Functions, and Bedrock AgentCore Code Interpreter.
- **Use AWS Step Functions (ASL)** instead of Lambda Durable Functions only if you need a visual state machine, Distributed Map (up to 10,000 parallel child executions), or 200+ native non-Lambda AWS service integrations.

---

## Architecture Map: Local Runtime Primitives -> Portable Contracts -> AWS Variants

```mermaid
flowchart LR
  subgraph Local["Local Runtime Primitives"]
    L_Loop["Agent Loop + Middleware"]
    L_HITL["HITL Approval Queue + Scheduled Jobs"]
    L_Store["Per-Thread JSON + SQLite Rounds"]
    L_DAG["DAG Flow Engine + Message Bus"]
    L_Eval["Batch Eval + Turn Spans + Outcome Ledger"]
    L_HTTP["HTTP Control Plane + Thread Sandbox"]
  end

  subgraph Contracts["Portable Contracts (packages/contracts)"]
    C_Harness["AgentHarness (Hooks, Interventions, Sessions, Tools)"]
    C_Durable["DurableStepRunner (step, wait, waitForCallback)"]
    C_State["CheckpointStore (compact state + blob offload + TTL)"]
    C_Events["EventBus + Scheduler"]
    C_Eval["EvalSuite (Trajectory, Simulator, HarnessOptimizer)"]
  end

  subgraph AWS["AWS Variants (variants/ + infra/cdk)"]
    A_Strands["01: Strands Harness SDK (Hooks + Interventions + MCP)"]
    A_LambdaDur["02: AWS Lambda Durable Functions (Event Functions)"]
    A_DDB["03 & 04: DynamoDB + S3 Offload (Strands & LangGraph)"]
    A_Evals["05: Strands Evals (Trajectory + Harness Optimization)"]
    A_Temporal["06: Temporal on Bedrock AgentCore (pre-release)"]
    A_StrandsDur["07: Strands + Lambda Durable (Combined Loop + HITL + DDB)"]
    A_ProjectoSdk["08: Projecto as SDK (Pure Local or AWS Callback Bridge)"]
    A_PiBridge["10: Pi Bridge (pi-agent-core, pi-durable, pi-codemode)"]
    A_EB["EventBridge Custom Bus + Scheduler"]
    A_Compute["Lambda Web Functions (HTTP/SSE) + MicroVMs (8h sandbox)"]
  end

  L_Loop --> C_Harness --> A_Strands
  C_Harness --> A_StrandsDur
  C_Durable --> A_StrandsDur
  C_State --> A_StrandsDur
  C_Harness --> A_ProjectoSdk
  C_Harness --> A_PiBridge
  C_Durable --> A_PiBridge
  C_State --> A_PiBridge
  L_HITL --> C_Durable --> A_LambdaDur
  L_Store --> C_State --> A_DDB
  L_DAG --> C_Events --> A_EB
  L_DAG -. "workflow/activity semantics" .-> A_Temporal
  L_Eval --> C_Eval --> A_Evals
  L_HTTP --> A_Compute
```

## Crash-Safe Turn & HITL Approval Replay Sequence

```mermaid
sequenceDiagram
  autonumber
  participant Op as Operator / Client
  participant API as Control Plane (Local HTTP or Lambda Web Function)
  participant Dur as Durable Loop (Local StepRunner or Lambda Durable)
  participant Store as Checkpoint Store (SQLite+Disk or DynamoDB+S3)
  participant LLM as Model Provider (Bedrock / OpenAI-compat)
  participant Gate as HITL Callback (ApprovalQueue or wait_for_callback)

  Op->>API: Submit task / turn
  API->>Dur: Start durable execution (async)
  Dur->>Store: Load latest session snapshot
  Dur->>Dur: step("model-turn-1")
  Dur->>LLM: Invoke model with composed context
  LLM-->>Dur: Tool request requiring human approval
  Dur->>Store: Persist step("model-turn-1") checkpoint

  Dur->>Gate: waitForCallback("approval-1", timeout=24h)
  Note over Dur,Gate: Execution suspends (zero idle compute cost on Lambda Durable)
  Gate-->>Op: Present approval packet (immutable scopeRevision)

  Op->>Gate: Approve (SendDurableExecutionCallbackSuccess)
  Gate-->>Dur: Resume with callback payload

  Note over Dur,Store: Deterministic replay skips completed step("model-turn-1")
  Dur->>Dur: step("tool-exec-1")
  Dur->>Store: Persist checkpoint (offload >350 KB blobs to S3)
  Dur->>Dur: step("model-turn-2")
  Dur->>LLM: Final synthesis
  LLM-->>Dur: Completed response
  Dur->>Store: Save snapshot + ordered tool trajectory spans
  Dur-->>API: Completed result
  API-->>Op: Return / stream answer
```

## Closed-Loop Eval & Harness Optimization

```mermaid
flowchart LR
  DS["JSONL Eval Datasets"] --> Det["1. Deterministic Assertions"]
  Spans["Ordered Tool Trajectory Spans"] --> Traj["2. TrajectoryEvaluator (exact / in-order / any-order)"]
  Receipts["Outcome Receipts (builder != verifier)"] --> Split["Train / Val / Test Split"]

  Det --> Traj --> Sim["3. Multi-Turn Simulator + LLM Judge"]
  Sim --> Split
  Split --> Opt["Harness Optimizer (LLM Prompt/Tool Refinement + Bayesian Config)"]
  Opt --> Budget["Objective: Max Pass Rate under Token & USD Budget"]
  Budget --> Diff["Reviewable Harness Diff (PR)"]
```

---

## Repository Layout

| Path | Language | What It Provides |
|---|---|---|
| `packages/contracts/` | TypeScript + JSON Schema | Shared portable contracts: `AgentHarness`, `Hook`, `Intervention`, `DurableStepRunner`, `CheckpointStore`, `ToolTrajectorySpan`, `OutcomeReceipt`, `EvalCase` |
| `variants/01-strands-harness-sdk/` | TypeScript | Modular agent harness separating observe-only **Hooks** from blocking/steering **Interventions** (HITL, budget, consent) with Strands Harness SDK alignment |
| `variants/02-lambda-durable-loop/` | TypeScript | AWS Lambda Durable Functions handler (`withDurableExecution`, `context.step`, `context.wait`, `context.waitForCallback`) + local replay test runner |
| `variants/03-strands-dynamodb-storage/` | Python | Single-table DynamoDB + S3 blob offload storage adapter (`strands-dynamodb-storage` compatible: gzip, TTL, multi-tenant prefixes, session snapshots) |
| `variants/04-langgraph-dynamodb-saver/` | Python | LangGraph `DynamoDBSaver` checkpointer pattern (<350 KB in DynamoDB, >350 KB S3 offload, HITL interrupt/resume, time-travel checkpoint history) |
| `variants/05-strands-evals-optimizer/` | Python | `TrajectoryEvaluator` (exact / in-order / any-order tool matching), multi-turn simulator, `OutcomeReceipt` verifier (`builder != verifier`), and budget-constrained harness optimizer |
| `variants/06-temporal-agentcore-preview/` | Python | Temporal workflow + activities pattern with HITL signal/update and Bedrock AgentCore Runtime worker bridge *(pre-release)* |
| `variants/07-strands-lambda-durable/` | TypeScript | **Combined Strands Durable**: Strands Hooks/Interventions running inside Lambda Durable `context.step()` + `waitForCallback()` + `CheckpointStore` |
| `variants/08-projecto-sdk/` | TypeScript | **Projecto as an SDK**: implements `@agent-durable/contracts` over Projecto's SDK client (`@projecto/core` + HTTP APIs), usable standalone or bridged with AWS Lambda Durable callbacks |
| `examples/adversarial-builder-judge/` | TypeScript | Runs the exact same adversarial **builder -> judge** loop using both the local in-process step runner and the Lambda Durable replay runner |
| `infra/cdk/` | TypeScript (AWS CDK v2) | Production-hardened stack: KMS CMK, Strands & LangGraph DynamoDB tables (PITR + TTL), S3 offload bucket, Lambda Durable Function (`DurableConfig`), EventBridge custom bus + Scheduler, CloudWatch alarms |

---

## Quick Start

### TypeScript workspace (contracts, variants 01 & 02, adversarial example, CDK)

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm --filter @agent-durable/cdk synth
```

### Python variants (03, 04, 05, 06)

Every Python variant runs its unit tests out of the box using stdlib + local in-memory adapters (no AWS credentials required), and includes optional extras in `pyproject.toml` for live AWS/Strands/LangGraph/Temporal SDKs.

```bash
python3 -m unittest discover -s variants/03-strands-dynamodb-storage/tests -v
python3 -m unittest discover -s variants/04-langgraph-dynamodb-saver/tests -v
python3 -m unittest discover -s variants/05-strands-evals-optimizer/tests -v
python3 -m unittest discover -s variants/06-temporal-agentcore-preview/tests -v
```

---

## References

- [Strands Evals](https://strandsagents.com/evals/)
- [Strands Harness SDK](https://github.com/strands-agents/harness-sdk)
- [Selection Guide](docs/selection-guide.md)
- [Portable Contracts](docs/contracts.md)
