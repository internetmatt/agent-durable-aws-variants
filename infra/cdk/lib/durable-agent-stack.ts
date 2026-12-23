import path from "node:path";
import { fileURLToPath } from "node:url";
import * as cdk from "aws-cdk-lib";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as iam from "aws-cdk-lib/aws-iam";
import * as kms from "aws-cdk-lib/aws-kms";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import type { Construct } from "constructs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface DurableAgentStackProps extends cdk.StackProps {
  /**
   * When true, optimizes for $0/mo idle dev/testing:
   * - Uses AWS-managed encryption instead of a $1/mo KMS CMK
   * - Skips $0.10/mo CloudWatch alarms (unless createAlarms=true)
   * - Uses DESTROY + autoDeleteObjects on S3 for clean teardown
   * Production (default false) uses CMK with rotation, PITR, RETAIN, and alarms.
   */
  readonly ephemeralDev?: boolean;
  /** Override alarm creation (defaults to !ephemeralDev). */
  readonly createAlarms?: boolean;
  /** Durable execution max wall-clock timeout in seconds (up to 31,622,400 = 1 year). */
  readonly durableExecutionTimeoutSeconds?: number;
  /** Days to retain durable execution history (1 to 90 days). */
  readonly durableRetentionDays?: number;
  /** SSM Parameter Store prefix for $0/mo Standard SecureString API keys (Gemini / Claude). */
  readonly ssmParameterPrefix?: string;
}

/**
 * AWS CDK v2 stack provisioning the full durable agent execution substrate:
 * - Optional customer-managed KMS key (prod) or $0 AWS-managed encryption (ephemeralDev)
 * - Single-table DynamoDB for strands-dynamodb-storage (TTL + PITR)
 * - Checkpoint + writes DynamoDB tables for LangGraph DynamoDBSaver (TTL + PITR)
 * - Encrypted S3 offload bucket for >350 KB compressed checkpoints and context blobs
 * - AWS Lambda Durable Function (Node.js 22+, DurableConfig, X-Ray active tracing)
 * - Scoped read-only SSM Parameter Store access ($0/mo Standard tier) for Gemini / Claude keys
 * - EventBridge custom event bus for agent status & callback coordination
 * - Production CloudWatch alarms for errors and throttles
 */
export class DurableAgentStack extends cdk.Stack {
  public readonly encryptionKey?: kms.Key;
  public readonly strandsStorageTable: dynamodb.Table;
  public readonly langgraphCheckpointsTable: dynamodb.Table;
  public readonly langgraphWritesTable: dynamodb.Table;
  public readonly offloadBucket: s3.Bucket;
  public readonly agentEventBus: events.EventBus;
  public readonly durableAgentFunction: lambda.Function;
  public readonly callbackResolverRole: iam.Role;

  constructor(scope: Construct, id: string, props: DurableAgentStackProps = {}) {
    super(scope, id, props);

    const ephemeralDev = props.ephemeralDev ?? false;
    const createAlarms = props.createAlarms ?? !ephemeralDev;
    const removalPolicy = ephemeralDev ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.RETAIN;
    const executionTimeoutSeconds = props.durableExecutionTimeoutSeconds ?? 7 * 24 * 3600;
    const retentionPeriodInDays = props.durableRetentionDays ?? 30;
    const ssmPrefix = (props.ssmParameterPrefix ?? "/agent-durable").replace(/\/+$/, "");

    // 1. CMK in production; AWS-managed keys in ephemeralDev ($0/mo fixed cost)
    if (!ephemeralDev) {
      this.encryptionKey = new kms.Key(this, "AgentStateKey", {
        description: "CMK for durable agent checkpoints, transcripts, and offload blobs",
        enableKeyRotation: true,
        removalPolicy,
      });
    }

    const tableEncryptionProps = this.encryptionKey
      ? {
          encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
          encryptionKey: this.encryptionKey,
        }
      : {
          encryption: dynamodb.TableEncryption.AWS_MANAGED,
        };

    // 2. Strands single-table storage (strands-dynamodb-storage)
    this.strandsStorageTable = new dynamodb.Table(this, "StrandsStorageTable", {
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      ...tableEncryptionProps,
      timeToLiveAttribute: "ttl",
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy,
    });

    // 3. LangGraph DynamoDBSaver tables (checkpoints + pending writes)
    this.langgraphCheckpointsTable = new dynamodb.Table(this, "LangGraphCheckpointsTable", {
      partitionKey: { name: "thread_id", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "checkpoint_id", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      ...tableEncryptionProps,
      timeToLiveAttribute: "ttl",
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy,
    });

    this.langgraphWritesTable = new dynamodb.Table(this, "LangGraphWritesTable", {
      partitionKey: { name: "thread_id", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "write_id", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      ...tableEncryptionProps,
      timeToLiveAttribute: "ttl",
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy,
    });

    // 4. Encrypted S3 offload bucket for >350 KB checkpoints and large context artifacts
    const bucketEncryptionProps = this.encryptionKey
      ? {
          encryption: s3.BucketEncryption.KMS,
          encryptionKey: this.encryptionKey,
        }
      : {
          encryption: s3.BucketEncryption.S3_MANAGED,
        };

    this.offloadBucket = new s3.Bucket(this, "CheckpointOffloadBucket", {
      ...bucketEncryptionProps,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      versioned: !ephemeralDev,
      removalPolicy,
      autoDeleteObjects: ephemeralDev,
      lifecycleRules: [
        {
          id: "expire-old-offloaded-checkpoints",
          enabled: true,
          expiration: cdk.Duration.days(90),
        },
      ],
    });

    // 5. EventBridge custom event bus for decoupled agent events and HITL approval notifications
    this.agentEventBus = new events.EventBus(this, "AgentEventBus", {
      eventBusName: `${cdk.Stack.of(this).stackName}-agent-bus`,
    });

    // 6. AWS Lambda Durable Function (Event Function, Node.js 22, X-Ray active tracing)
    const logGroup = new logs.LogGroup(this, "DurableAgentLogs", {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy,
    });

    this.durableAgentFunction = new lambda.Function(this, "DurableAgentFunction", {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: "durable-agent-entry.handler",
      code: lambda.Code.fromAsset(path.join(__dirname, "..", "lambda")),
      timeout: cdk.Duration.minutes(5),
      memorySize: 512,
      tracing: lambda.Tracing.ACTIVE,
      logGroup,
      environment: {
        STRANDS_STORAGE_TABLE: this.strandsStorageTable.tableName,
        LANGGRAPH_CHECKPOINTS_TABLE: this.langgraphCheckpointsTable.tableName,
        LANGGRAPH_WRITES_TABLE: this.langgraphWritesTable.tableName,
        CHECKPOINT_OFFLOAD_BUCKET: this.offloadBucket.bucketName,
        AGENT_EVENT_BUS_NAME: this.agentEventBus.eventBusName,
        GEMINI_API_KEY_SSM_PARAM: `${ssmPrefix}/gemini-api-key`,
        ANTHROPIC_API_KEY_SSM_PARAM: `${ssmPrefix}/anthropic-api-key`,
      },
    });

    const cfnFunction = this.durableAgentFunction.node.defaultChild as lambda.CfnFunction;
    cfnFunction.addPropertyOverride("DurableConfig", {
      ExecutionTimeout: executionTimeoutSeconds,
      RetentionPeriodInDays: retentionPeriodInDays,
    });

    // Least-privilege IAM grants
    this.strandsStorageTable.grantReadWriteData(this.durableAgentFunction);
    this.langgraphCheckpointsTable.grantReadWriteData(this.durableAgentFunction);
    this.langgraphWritesTable.grantReadWriteData(this.durableAgentFunction);
    this.offloadBucket.grantReadWrite(this.durableAgentFunction);
    this.agentEventBus.grantPutEventsTo(this.durableAgentFunction);
    this.encryptionKey?.grantEncryptDecrypt(this.durableAgentFunction);

    // Scoped SSM Parameter Store read for $0/mo Standard SecureString API keys
    this.durableAgentFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ssm:GetParameter", "ssm:GetParameters"],
        resources: [
          cdk.Stack.of(this).formatArn({
            service: "ssm",
            resource: "parameter",
            resourceName: `${ssmPrefix.replace(/^\/+/, "")}/*`,
          }),
        ],
      }),
    );

    // 7. Scoped IAM role for external HITL approval service calling durable callback APIs
    this.callbackResolverRole = new iam.Role(this, "HitlCallbackResolverRole", {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      description: "Scoped role allowing approval endpoints to resume suspended durable executions",
    });
    this.callbackResolverRole.addToPolicy(
      new iam.PolicyStatement({
        actions: [
          "lambda:SendDurableExecutionCallbackSuccess",
          "lambda:SendDurableExecutionCallbackFailure",
        ],
        resources: [this.durableAgentFunction.functionArn],
      }),
    );

    // 8. Operational alarms on Lambda errors and throttles (enabled by default in prod)
    if (createAlarms) {
      new cloudwatch.Alarm(this, "DurableAgentErrorsAlarm", {
        metric: this.durableAgentFunction.metricErrors({ period: cdk.Duration.minutes(5) }),
        threshold: 1,
        evaluationPeriods: 1,
        alarmDescription: "Alerts when the durable agent function logs invocation errors",
      });

      new cloudwatch.Alarm(this, "DurableAgentThrottlesAlarm", {
        metric: this.durableAgentFunction.metricThrottles({ period: cdk.Duration.minutes(5) }),
        threshold: 1,
        evaluationPeriods: 1,
        alarmDescription: "Alerts when the durable agent function is throttled",
      });
    }

    // Stack outputs
    new cdk.CfnOutput(this, "StrandsStorageTableName", {
      value: this.strandsStorageTable.tableName,
    });
    new cdk.CfnOutput(this, "LangGraphCheckpointsTableName", {
      value: this.langgraphCheckpointsTable.tableName,
    });
    new cdk.CfnOutput(this, "CheckpointOffloadBucketName", {
      value: this.offloadBucket.bucketName,
    });
    new cdk.CfnOutput(this, "DurableAgentFunctionArn", {
      value: this.durableAgentFunction.functionArn,
    });
    new cdk.CfnOutput(this, "AgentEventBusName", {
      value: this.agentEventBus.eventBusName,
    });
  }
}
