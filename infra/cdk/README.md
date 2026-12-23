# AWS CDK v2 Stack (`infra/cdk`)

Provisions the full AWS substrate backing all durable agent variants:

- Customer-managed **KMS key** (rotation enabled) encrypting DynamoDB tables and S3 offload blobs.
- **Strands single-table DynamoDB** (`PK=pk`, `SK=sk`, TTL=`ttl`, PITR enabled).
- **LangGraph `DynamoDBSaver` tables** (`thread_id`/`checkpoint_id` + `thread_id`/`write_id`, TTL=`ttl`, PITR enabled).
- **S3 checkpoint offload bucket** (KMS encrypted, SSL enforced, all public access blocked, 90-day lifecycle expiry).
- **AWS Lambda Durable Function** (Node.js 22, X-Ray active tracing, `DurableConfig`, least-privilege IAM grants) + scoped HITL callback resolver role (`lambda:SendDurableExecutionCallbackSuccess` / `Failure`).
- **EventBridge custom event bus** + **CloudWatch alarms** on Lambda errors and throttles.

## Commands

```bash
pnpm --filter @agent-durable/cdk test
pnpm --filter @agent-durable/cdk synth
# $0/mo idle dev deploy (AWS-managed encryption, no CMK, no alarms, SSM Standard params):
# npx cdk deploy -c ephemeralDev=true
```
