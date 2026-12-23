# Variant 04: LangGraph `DynamoDBSaver` + S3 Offload (Python)

Reference implementation and CDK-backed schema for LangGraph state persistence using [`langgraph-checkpoint-dynamodb`](https://pypi.org/project/langgraph-checkpoint-dynamodb/):

- Checkpoints under **350 KB** stay inline in DynamoDB (compressed + TTL).
- Checkpoints over **350 KB** automatically offload to S3 with SHA-256 verification.
- Supports **HITL interrupts** (`status="interrupted"`) and **time-travel branching** (`fork_from(thread_id, checkpoint_id, patch)`).

```bash
python3 -m unittest discover -s variants/04-langgraph-dynamodb-saver/tests -v
```
