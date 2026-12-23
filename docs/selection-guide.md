# Selection Guide: AWS Durable Agent Execution Variants

This guide helps you pick the right AWS runtime and persistence pattern for your AI agent architecture without locking into a single cloud framework.

## Decision Matrix

| Need | Recommended Variant | Why It Fits | When NOT to Pick It |
|---|---|---|---|
| **Code-first durable loop with HITL waits & retries** | `02-lambda-durable-loop` (**AWS Lambda Durable Functions**) | Native TS/Python loops (`context.step()`, `context.wait()`, `context.waitForCallback()`), zero idle wait billing up to 1 year on async executions, deterministic replay from last completed step. | Need visual ASL state machines, Distributed Map (10,000 child executions), or 200+ native AWS service integrations -> use **AWS Step Functions** instead. |
| **Framework already owns the loop (Strands) + need durable sessions/memory** | `03-strands-dynamodb-storage` (**Single-Table DynamoDB + S3 Offload**) | Persists session snapshots, long-term memory, transcripts, and offloaded context in one DynamoDB table with optional S3 offload, gzip, TTL, and multi-tenant prefixes. | Need code-first step replay across long waits -> combine with `02-lambda-durable-loop`. |
| **LangGraph state graphs + HITL + time-travel** | `04-langgraph-dynamodb-saver` (**LangGraph `DynamoDBSaver` + S3 Offload**) | Stores compact checkpoints (<350 KB) in DynamoDB and offloads larger payloads to S3 with compression and TTL; supports graph interrupt/resume and time-travel debugging. | Not using LangGraph -> prefer `03-strands-dynamodb-storage` or portable `CheckpointStore`. |
| **Modular agent loop with explicit guardrails & MCP** | `01-strands-harness-sdk` (**Strands Harness SDK**) | Cleanly separates observe-only **Hooks** from blocking/steering **Interventions** (HITL, budget, consent, policy), plus MCP tool integration and context management. | Only need a hosted control plane with zero custom loop code. |
| **Automated regression testing & prompt/config optimization** | `05-strands-evals-optimizer` (**Strands Evals**) | Deterministic + LLM-as-judge evaluators, ordered `TrajectoryEvaluator`, multi-turn simulators, and budget-constrained harness optimization outputting reviewable diffs. | One-off manual spot checks only. |
| **Temporal workflow/activity semantics on AgentCore** | `06-temporal-agentcore-preview` (**Temporal on Bedrock AgentCore**) | Familiar Temporal deterministic workflows, signals, queries, and activities while hosting workers on Bedrock AgentCore Runtime. | Production workloads requiring GA SLA today (Temporal lists AgentCore Runtime support as **pre-release**). |
| **Strands Harness + zero-idle durable replay together** | `07-strands-lambda-durable` (**Combined Strands Durable**) | Wraps every Strands model/tool turn in `context.step()`, routes Strands HITL interventions to `waitForCallback()`, and snapshots sessions to DynamoDB + S3. | Simple single-turn handlers that do not need multi-step replay or HITL waits. |
| **Use Projecto itself as an SDK (pure or bridged to AWS)** | `08-projecto-sdk` (**Projecto SDK Client & Hooks**) | Keeps approvals, ordered supply-chain spans, checkpoints, and `OutcomeReceipt`s (`builder != verifier`) inside Projecto via `@projecto/core` + HTTP SDK — works standalone or as the control-plane callback target for Variant 07 on AWS. | Fully air-gapped AWS accounts with no Projecto control plane. |

## Complementary AWS Compute & Eventing Choices

- **Control-plane HTTP API (Express / Hono / Fastify):** Use **AWS Lambda Web Functions** (On-Demand, active-CPU billing, native SSE streaming) when keeping a Node.js HTTP server as-is; otherwise use **API Gateway HTTP API** in front of Event Functions.
- **Untrusted / AI-generated code sandboxes:** Use **AWS Lambda MicroVMs** (Firecracker, customer-managed launch/suspend/resume/terminate, retained disk/memory/processes up to 8 hours, VM-level isolation) rather than shared-process directory sandboxes.
- **Scheduled agent loops (e.g. periodic coordinators):** Use **EventBridge Scheduler** (with DLQ + CloudWatch alarms) rather than always-on cron workers.
- **Decoupled service pub/sub:** Use **EventBridge custom event bus (`eventsv2`)** for multi-subscriber application events with retention, replay, and schema governance.
