# Variant 02: AWS Lambda Durable Functions Loop (TypeScript)

Code-first checkpoint/replay orchestration using the **AWS Lambda Durable Functions** programming model (`@aws/durable-execution-sdk-js`):

- `context.step(name, fn)` checkpoints model calls and side-effecting tools so replays never double-execute or double-bill.
- `context.waitForCallback(name, submitter, options)` suspends execution for up to 1 year with **zero idle compute charges** until an operator calls `SendDurableExecutionCallbackSuccess` / `SendDurableExecutionCallbackFailure`.
- Immutable `scopeRevision` binds the operator's approval to the exact planned action and parameters.
- `LocalDurableReplayRunner` exercises the full suspend -> callback -> replay lifecycle locally with zero AWS credentials.

See `infra/cdk/lib/durable-agent-stack.ts` for the matching `lambda.Function` with `durableConfig`.

```bash
pnpm --filter @agent-durable/variant-02-lambda-durable-loop test
```
