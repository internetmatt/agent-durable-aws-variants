import * as cdk from "aws-cdk-lib";
import { DurableAgentStack } from "../lib/durable-agent-stack.js";

const app = new cdk.App();

const ephemeralDev = app.node.tryGetContext("ephemeralDev") === "true";

new DurableAgentStack(app, "AgentDurableAwsVariantsStack", {
  ephemeralDev,
  description: "Durable AI agent stack: KMS, Strands/LangGraph DynamoDB, S3 offload, Lambda Durable Function, EventBridge",
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? "us-east-1",
  },
});
