/**
 * Minimal AWS Lambda Durable Functions entrypoint bundled by infra/cdk.
 * In production, wrap with `@aws/durable-execution-sdk-js` `withDurableExecution`
 * and wire `adaptAwsDurableContext` from `variants/02-lambda-durable-loop`.
 */
export async function handler(event) {
  return {
    ok: true,
    taskId: event?.taskId ?? "unknown",
    strandsTable: process.env.STRANDS_STORAGE_TABLE ?? "",
    offloadBucket: process.env.CHECKPOINT_OFFLOAD_BUCKET ?? "",
    eventBus: process.env.AGENT_EVENT_BUS_NAME ?? "",
  };
}
