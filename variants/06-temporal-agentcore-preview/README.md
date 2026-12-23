# Variant 06: Temporal on Amazon Bedrock AgentCore Runtime (Pre-Release)

> **Status note:** Temporal documentation lists Amazon Bedrock AgentCore Runtime support as **pre-release**. Validate SLA and runtime limits before using in production.

Demonstrates the deterministic Temporal workflow + activity + HITL signal/query pattern (`DurableAgentTemporalWorkflow`) ready to wrap with `temporalio.workflow` and `temporalio.activity` decorators when hosting workers on Bedrock AgentCore Runtime.

```bash
python3 -m unittest discover -s variants/06-temporal-agentcore-preview/tests -v
```
