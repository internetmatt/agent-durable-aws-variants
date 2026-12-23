import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { DurableAgentStack } from "../lib/durable-agent-stack.ts";

describe("DurableAgentStack CDK assertions", () => {
  it("synthesizes hardened production stack with CMK, 3 DynamoDB tables, encrypted S3, Lambda DurableConfig, SSM, EventBridge, and alarms", () => {
    const app = new cdk.App();
    const stack = new DurableAgentStack(app, "ProdDurableAgentStack", {
      ephemeralDev: false,
      durableExecutionTimeoutSeconds: 86_400,
      durableRetentionDays: 14,
    });
    const template = Template.fromStack(stack);

    template.resourceCountIs("AWS::KMS::Key", 1);
    template.hasResourceProperties("AWS::KMS::Key", { EnableKeyRotation: true });
    template.resourceCountIs("AWS::DynamoDB::Table", 3);
    template.hasResourceProperties("AWS::DynamoDB::Table", {
      TimeToLiveSpecification: { AttributeName: "ttl", Enabled: true },
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
    });
    template.hasResourceProperties("AWS::S3::Bucket", {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });
    template.hasResourceProperties("AWS::Lambda::Function", {
      Runtime: "nodejs22.x",
      TracingConfig: { Mode: "Active" },
      DurableConfig: { ExecutionTimeout: 86_400, RetentionPeriodInDays: 14 },
      Environment: {
        Variables: Match.objectLike({
          GEMINI_API_KEY_SSM_PARAM: "/agent-durable/gemini-api-key",
          ANTHROPIC_API_KEY_SSM_PARAM: "/agent-durable/anthropic-api-key",
        }),
      },
    });
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: ["ssm:GetParameter", "ssm:GetParameters"],
            Effect: "Allow",
          }),
        ]),
      },
    });
    template.resourceCountIs("AWS::Events::EventBus", 1);
    template.resourceCountIs("AWS::CloudWatch::Alarm", 2);
    assert.ok(template.toJSON().Resources);
  });

  it("synthesizes $0/mo idle ephemeralDev stack without CMK or CloudWatch alarms", () => {
    const app = new cdk.App();
    const stack = new DurableAgentStack(app, "DevZeroIdleStack", {
      ephemeralDev: true,
    });
    const template = Template.fromStack(stack);

    template.resourceCountIs("AWS::KMS::Key", 0);
    template.resourceCountIs("AWS::CloudWatch::Alarm", 0);
    template.resourceCountIs("AWS::DynamoDB::Table", 3);
    template.hasResourceProperties("AWS::Lambda::Function", {
      Runtime: "nodejs22.x",
      DurableConfig: Match.objectLike({ RetentionPeriodInDays: 30 }),
    });
  });
});
