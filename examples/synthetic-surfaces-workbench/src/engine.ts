import crypto from "node:crypto";
import {
  LinearIntakeCoordinator,
  LocalRealtimeVoiceController,
  SlackApprovalGateway,
  assertVoiceMutationBlocked,
  computeHmacSha256Hex,
  computeSlackSignature,
  verifyHmacSha256Hex,
  verifySlackSignature,
  type HarnessIntervention,
  type ToolTrajectorySpan,
  type VoiceTurnTakingPreset,
} from "@agent-durable/contracts";
import type { ModelAdapter } from "@agent-durable/variant-01-strands-harness";
import { createStrandsDurableWorkflow } from "@agent-durable/variant-07-strands-lambda-durable";
import {
  InMemoryPiDurableStorage,
  PiDurableCheckpointStore,
  PiDurableReplayRunner,
  createGitHubConnector,
  createLinearConnector,
  createSlackConnector,
  parseSlackInteractiveEnvelope,
  resolveModelAdapterFromEnv,
  type GitHubConnector,
  type LinearConnector,
  type PiDurableEntry,
  type SlackConnector,
} from "@agent-durable/variant-10-pi-agent-durable-bridge";

export type SurfaceId =
  | "slack"
  | "discord"
  | "projecto-web"
  | "mobile"
  | "voice"
  | "notifications"
  | "email";

export type SlackChannel = "approvals" | "ops-alerts" | "eng-factory";
export type DiscordChannel = "agent-ops" | "deployments";
export type ApprovalStatus = "awaiting_approval" | "approved" | "rejected" | "revised" | "expired" | "failed";

export interface SlackApprovalCard {
  runId: string;
  action: string;
  prompt: string;
  scopeRevision: string;
  callbackId: string;
  status: ApprovalStatus;
  decidedBy?: string;
  note?: string;
}

export interface SlackThreadReply {
  id: string;
  author: string;
  text: string;
  createdAt: string;
}

export interface SlackMessage {
  id: string;
  channel: SlackChannel;
  author: string;
  role: "bot" | "human" | "system";
  text: string;
  createdAt: string;
  approvalCard?: SlackApprovalCard;
  threadReplies: SlackThreadReply[];
}

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordMessage {
  id: string;
  channel: DiscordChannel;
  author: string;
  text: string;
  createdAt: string;
  embed?: {
    title: string;
    description: string;
    color: string;
    runId?: string;
    action?: string;
    scopeRevision?: string;
    status?: ApprovalStatus;
    fields: DiscordEmbedField[];
  };
}

export interface MobilePushItem {
  id: string;
  app: "Projecto iOS" | "Spot Mobile" | "Slack Mobile" | "Discord Mobile";
  title: string;
  body: string;
  createdAt: string;
  runId?: string;
  requiresAction?: boolean;
  status?: ApprovalStatus;
  scopeRevision?: string;
}

export interface VoiceTranscriptEntry {
  id: string;
  speaker: "user" | "assistant" | "system";
  text: string;
  outcome?: string;
  bargeInTriggered?: boolean;
  blockedMutation?: boolean;
  createdAt: string;
}

export interface NotificationItem {
  id: string;
  surface: SurfaceId;
  severity: "approval" | "security" | "success" | "warning" | "info";
  title: string;
  body: string;
  read: boolean;
  createdAt: string;
  runId?: string;
}

export interface EmailMessage {
  id: string;
  to: string;
  from: string;
  subject: string;
  category: "approval" | "digest" | "pr" | "timeout";
  preview: string;
  body: string;
  read: boolean;
  createdAt: string;
  runId?: string;
  actionScopeRevision?: string;
  status?: ApprovalStatus;
}

export interface MemoryNote {
  id: string;
  namespace: string;
  text: string;
  source: SurfaceId;
  createdAt: string;
}

export interface WorkbenchRunRecord {
  runId: string;
  traceId: string;
  sessionId: string;
  prompt: string;
  sourceSurface: SurfaceId;
  status: ApprovalStatus | "completed" | "blocked";
  modelCalls: number;
  replayedSteps: number;
  revisionsHandled: number;
  action?: string;
  scopeRevision?: string;
  callbackId?: string;
  output?: string;
  reason?: string;
  draftPrUrl?: string;
  trajectory: ToolTrajectorySpan[];
  commitLog: PiDurableEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface WorkbenchSnapshot {
  modelLane: {
    mode: "live" | "simulated";
    provider: string;
    modelName: string;
  };
  targetRepo: {
    ownerRepo: string;
    baseBranch: string;
    filePath: string;
  };
  connectors: {
    slack: {
      mode: "live" | "synthetic";
      channelConfigured: boolean;
      allowlistCount: number;
    };
    linear: {
      mode: "live" | "synthetic";
      webhookConfigured: boolean;
      triggerLabel: string;
    };
    github: {
      mode: "live" | "synthetic";
      ownerRepo: string;
      draftOnly: true;
    };
  };
  approverAllowlist: string[];
  unreadNotifications: number;
  pendingApprovals: number;
  slackMessages: SlackMessage[];
  discordMessages: DiscordMessage[];
  runs: WorkbenchRunRecord[];
  mobilePushes: MobilePushItem[];
  voice: {
    snapshot: ReturnType<LocalRealtimeVoiceController["snapshot"]>;
    blockedMutationCount: number;
    transcriptLog: VoiceTranscriptEntry[];
  };
  notifications: NotificationItem[];
  emails: EmailMessage[];
  memory: MemoryNote[];
}

export interface StartRunInput {
  prompt: string;
  sourceSurface?: SurfaceId;
  requireApproval?: boolean;
  sourceContext?: {
    linearIssueId?: string;
    linearIssueUuid?: string;
    linearIssueUrl?: string;
  };
}

export interface SyntheticWorkbenchOptions {
  useLiveModel?: boolean;
  env?: NodeJS.ProcessEnv;
  slackConnector?: SlackConnector;
  linearConnector?: LinearConnector;
  githubConnector?: GitHubConnector;
}

export interface DecideApprovalInput {
  runId: string;
  decision: "approved" | "rejected" | "revised";
  actorId: string;
  sourceSurface?: SurfaceId;
  tamperSignature?: boolean;
  note?: string;
}

export interface LinearIntakeInput {
  issueId?: string;
  title?: string;
  labels?: string[];
}

export type VoiceActionInput =
  | { action: "preset"; preset: VoiceTurnTakingPreset }
  | { action: "ptt_down" }
  | { action: "ptt_up" }
  | { action: "speak_start"; text?: string }
  | { action: "speak_end" }
  | { action: "interrupt" }
  | { action: "transcript"; text: string };

const SYNTHETIC_SLACK_SECRET = "synthetic-slack-signing-secret-local-workbench";
const SYNTHETIC_LINEAR_SECRET = "synthetic-linear-webhook-secret-local-workbench";
const DEFAULT_APPROVER_ALLOWLIST = ["ops-lead", "sec-reviewer"] as const;
const APPROVAL_TRIGGER_RE = /\b(deploy|release|ship|publish|merge|rotate|delete|prod)\b/i;
const VOICE_MUTATION_RE = /\b(deploy|approve|merge|ship|publish|delete|rotate)\b/i;
const DEFAULT_TTL_SECONDS = 3600;

function parseAllowlist(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) {
    return [...DEFAULT_APPROVER_ALLOWLIST];
  }
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : [...DEFAULT_APPROVER_ALLOWLIST];
}

export class SyntheticWorkbenchEngine {
  private readonly slackGateway = new SlackApprovalGateway();
  private readonly linearCoordinator = new LinearIntakeCoordinator();
  private readonly storage = new InMemoryPiDurableStorage();
  private readonly replayRunner = new PiDurableReplayRunner(this.storage);
  private readonly checkpointStore = new PiDurableCheckpointStore(this.storage);
  private readonly voiceController: LocalRealtimeVoiceController;
  private readonly listeners = new Set<(snapshot: WorkbenchSnapshot) => void>();

  private readonly slackMessages: SlackMessage[] = [];
  private readonly discordMessages: DiscordMessage[] = [];
  private readonly runs = new Map<string, WorkbenchRunRecord>();
  private readonly runCallCounters = new Map<string, { modelCalls: number; requireApproval?: boolean; approvedBy?: string }>();
  private readonly runMeta = new Map<
    string,
    {
      slackChannelId?: string;
      slackThreadTs?: string;
      linearIssueId?: string;
      linearIssueUuid?: string;
      linearIssueUrl?: string;
      draftPrUrl?: string;
      githubError?: string;
    }
  >();
  private readonly mobilePushes: MobilePushItem[] = [];
  private readonly voiceTranscriptLog: VoiceTranscriptEntry[] = [];
  private readonly notifications: NotificationItem[] = [];
  private readonly emails: EmailMessage[] = [];
  private readonly memory: MemoryNote[] = [];

  private readonly liveModelLane: { provider: string; modelName: string; adapter: ModelAdapter } | null;
  private readonly approverAllowlist: string[];
  private readonly slackSigningSecret: string;
  private readonly linearWebhookSecret: string;
  private readonly linearTriggerLabel: string;
  private readonly slackChannelId: string;
  private readonly slackAlertChannelId: string;
  private readonly targetRepo: { ownerRepo: string; baseBranch: string; filePath: string };
  private readonly slackConnector: SlackConnector | null;
  private readonly linearConnector: LinearConnector | null;
  private readonly githubConnector: GitHubConnector | null;
  private blockedMutationCount = 0;
  private syntheticTimeOffsetSeconds = 0;
  private runSeq = 0;

  constructor(options: SyntheticWorkbenchOptions = {}) {
    const env = options.env ?? process.env;
    const shouldUseLive = options.useLiveModel ?? env.USE_LIVE_MODEL === "1";
    const resolved = shouldUseLive ? resolveModelAdapterFromEnv(env) : null;
    this.liveModelLane = resolved
      ? { provider: resolved.provider, modelName: resolved.modelName, adapter: resolved.adapter }
      : null;

    this.approverAllowlist = parseAllowlist(env.SLACK_APPROVER_ALLOWLIST);
    this.slackSigningSecret = env.SLACK_SIGNING_SECRET?.trim() || SYNTHETIC_SLACK_SECRET;
    this.linearWebhookSecret = env.LINEAR_WEBHOOK_SECRET?.trim() || SYNTHETIC_LINEAR_SECRET;
    this.linearTriggerLabel = env.LINEAR_TRIGGER_LABEL?.trim() || "factory-ready";
    this.slackChannelId = env.SLACK_CHANNEL_ID?.trim() || "";
    this.slackAlertChannelId = env.SLACK_ALERT_CHANNEL_ID?.trim() || this.slackChannelId;
    this.targetRepo = {
      ownerRepo: env.GITHUB_OWNER_REPO?.trim() || "example-org/sandbox-exhibit",
      baseBranch: env.GITHUB_BASE_BRANCH?.trim() || "main",
      filePath: env.GITHUB_TARGET_FILE?.trim() || "studies/christmas-tree/index.html",
    };

    const slackBotToken = env.SLACK_BOT_TOKEN?.trim();
    this.slackConnector =
      options.slackConnector ??
      (slackBotToken && this.slackChannelId
        ? createSlackConnector({
            botToken: slackBotToken,
            signingSecret: this.slackSigningSecret,
            approverAllowlist: this.approverAllowlist,
            defaultChannel: this.slackChannelId,
            gateway: this.slackGateway,
          })
        : null);

    const linearApiKey = env.LINEAR_API_KEY?.trim();
    this.linearConnector =
      options.linearConnector ??
      (linearApiKey
        ? createLinearConnector({
            apiKey: linearApiKey,
            webhookSecret: this.linearWebhookSecret,
            coordinator: this.linearCoordinator,
          })
        : null);

    const githubToken = env.GITHUB_TOKEN?.trim();
    this.githubConnector =
      options.githubConnector ??
      (githubToken
        ? createGitHubConnector({
            token: githubToken,
            ownerRepo: this.targetRepo.ownerRepo,
          })
        : null);

    this.voiceController = new LocalRealtimeVoiceController({
      preset: "conversational",
      callbacks: {
        onStateChange: () => {
          this.emit();
        },
      },
    });

    this.seedInitialState();
  }

  private currentEpochSeconds(): number {
    return Math.floor(Date.now() / 1000) + this.syntheticTimeOffsetSeconds;
  }

  private nowIso(): string {
    return new Date().toISOString();
  }

  private nextId(prefix: string): string {
    return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  }

  private seedInitialState(): void {
    const now = this.nowIso();
    this.slackMessages.push(
      {
        id: this.nextId("slk"),
        channel: "approvals",
        author: "Iggy Bot",
        role: "bot",
        text: "Synthetic Slack workbench ready. Start a deploy run or trigger a Linear webhook to test signed Block Kit approval cards.",
        createdAt: now,
        threadReplies: [],
      },
      {
        id: this.nextId("slk"),
        channel: "ops-alerts",
        author: "Guardrails",
        role: "system",
        text: `HMAC verification & allowlist enforcement active (allowed approvers: ${this.approverAllowlist.join(", ")}). Target: ${this.targetRepo.ownerRepo} (${this.targetRepo.filePath}).`,
        createdAt: now,
        threadReplies: [],
      },
      {
        id: this.nextId("slk"),
        channel: "eng-factory",
        author: "Linear Bridge",
        role: "bot",
        text: "Listening for signed Linear issue events carrying label `factory-ready`.",
        createdAt: now,
        threadReplies: [],
      },
    );

    this.discordMessages.push(
      {
        id: this.nextId("dsc"),
        channel: "agent-ops",
        author: "Projecto Relay",
        text: "Discord surface synchronized with Slack, Mobile, Projecto Web, Voice, Notifications, and Email.",
        createdAt: now,
      },
      {
        id: this.nextId("dsc"),
        channel: "deployments",
        author: "Release Watch",
        text: "Zero-merge invariant enforced: agent runs only open draft PRs after human approval.",
        createdAt: now,
      },
    );

    this.emails.push({
      id: this.nextId("eml"),
      to: "operator@example.test",
      from: "digest@factory.example.test",
      subject: "Daily 08:30 Merge Digest — 0 blocked, 1 synthetic sandbox active",
      category: "digest",
      preview: "High-risk PRs wait for your explicit approval in Slack, Email, or CLI.",
      body: [
        "Good morning,",
        "",
        "• Risk policy: Low-risk PRs auto-land after dual-OS checks; high-risk PRs wait for explicit human approval.",
        "• Voice safety: Spoken turns carry zero mutating authority (ADR 0001).",
        "• Durable replay: Step 1 checkpoints write-ahead so resumed turns never re-bill completed model calls.",
        "",
        "Trigger a deploy run in the top toolbar to see an interactive approval email land here.",
      ].join("\n"),
      read: false,
      createdAt: now,
    });

    this.memory.push(
      {
        id: this.nextId("mem"),
        namespace: "policy",
        text: "High-risk actions (deploy, merge, rotate) require signed approval from ops-lead or sec-reviewer.",
        source: "projecto-web",
        createdAt: now,
      },
      {
        id: this.nextId("mem"),
        namespace: "voice",
        text: "Spoken utterances may interrupt TTS playback or draft ideas, never approve mutating tool calls.",
        source: "voice",
        createdAt: now,
      },
    );

    this.notifications.push({
      id: this.nextId("ntf"),
      surface: "projecto-web",
      severity: "info",
      title: "Synthetic Multi-Surface Workbench Online",
      body: "All 7 surfaces are synchronized over SSE and backed by real contracts.",
      read: false,
      createdAt: now,
    });
  }

  subscribe(listener: (snapshot: WorkbenchSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  private isLiveConnectorMode(): boolean {
    return Boolean(this.slackConnector || this.githubConnector || this.linearConnector);
  }

  getSnapshot(): WorkbenchSnapshot {
    const runs = [...this.runs.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return {
      modelLane: this.liveModelLane
        ? {
            mode: "live",
            provider: this.liveModelLane.provider,
            modelName: this.liveModelLane.modelName,
          }
        : {
            mode: "simulated",
            provider: "deterministic-local",
            modelName: "strands-replay-sim-v1",
          },
      targetRepo: { ...this.targetRepo },
      connectors: {
        slack: {
          mode: this.slackConnector ? "live" : "synthetic",
          channelConfigured: Boolean(this.slackChannelId),
          allowlistCount: this.approverAllowlist.length,
        },
        linear: {
          mode: this.linearConnector ? "live" : "synthetic",
          webhookConfigured: this.linearWebhookSecret !== SYNTHETIC_LINEAR_SECRET,
          triggerLabel: this.linearTriggerLabel,
        },
        github: {
          mode: this.githubConnector ? "live" : "synthetic",
          ownerRepo: this.targetRepo.ownerRepo,
          draftOnly: true,
        },
      },
      approverAllowlist: this.isLiveConnectorMode() ? [] : [...this.approverAllowlist],
      unreadNotifications: this.notifications.filter((n) => !n.read).length,
      pendingApprovals: runs.filter((r) => r.status === "awaiting_approval").length,
      slackMessages: this.slackMessages.map((m) => ({
        ...m,
        approvalCard: m.approvalCard ? { ...m.approvalCard } : undefined,
        threadReplies: m.threadReplies.map((t) => ({ ...t })),
      })),
      discordMessages: this.discordMessages.map((m) => ({
        ...m,
        embed: m.embed ? { ...m.embed, fields: m.embed.fields.map((f) => ({ ...f })) } : undefined,
      })),
      runs: runs.map((r) => ({
        ...r,
        trajectory: r.trajectory.map((t) => ({ ...t })),
        commitLog: r.commitLog.map((e) => ({ ...e })),
      })),
      mobilePushes: this.mobilePushes.map((p) => ({ ...p })),
      voice: {
        snapshot: this.voiceController.snapshot(),
        blockedMutationCount: this.blockedMutationCount,
        transcriptLog: this.voiceTranscriptLog.map((t) => ({ ...t })),
      },
      notifications: this.notifications.map((n) => ({ ...n })),
      emails: this.emails.map((e) => ({ ...e })),
      memory: this.memory.map((m) => ({ ...m })),
    };
  }

  private buildWorkflowForRun(runId: string) {
    const counters = this.runCallCounters.get(runId)!;
    const approvalGate: HarnessIntervention = {
      name: "guarded-prod-deploy",
      evaluateTool: (_ctx, req) =>
        req.toolName === "deploy_prod"
          ? {
              action: "require_approval",
              approvalAction: "deploy_prod",
              prompt: `Approve guarded action "${req.toolName}" for run ${runId}?`,
              scopeRevision: `rev-${runId}`,
              ttlSeconds: DEFAULT_TTL_SECONDS,
            }
          : { action: "allow" },
    };

    const model: ModelAdapter = async (messages, ctx) => {
      counters.modelCalls += 1;
      const latestText = messages[messages.length - 1]?.content ?? "";
      const hasRevision = messages.some(
        (m) => m.role === "system" && m.content.includes("requested revisions"),
      );
      const needsApproval =
        Boolean(counters.requireApproval) || APPROVAL_TRIGGER_RE.test(latestText);

      if (counters.modelCalls === 1 && needsApproval) {
        return {
          text: "Planning guarded deploy_prod execution.",
          toolCalls: [
            {
              callId: "deploy-1",
              toolName: "deploy_prod",
              args: { target: "production", runId, prompt: latestText.slice(0, 120) },
            },
          ],
          tokensUsed: 180,
          estimatedCostUsd: 0.0018,
        };
      }

      if (this.liveModelLane && !needsApproval) {
        return this.liveModelLane.adapter(messages, ctx);
      }

      if (hasRevision && counters.modelCalls === 2) {
        return {
          text: `Revised plan ready for ${runId}: switched to canary rollout (5% traffic) with automatic rollback.`,
          tokensUsed: 140,
          estimatedCostUsd: 0.0014,
        };
      }

      return {
        text: needsApproval
          ? `Run ${runId} approved and executed. Draft PR opened with full trace evidence.`
          : `Completed read-only response for "${latestText.slice(0, 80)}". No approval required.`,
        tokensUsed: 95,
        estimatedCostUsd: 0.0009,
      };
    };

    let lastPending: {
      callbackId: string;
      action: string;
      prompt: string;
      scopeRevision: string;
    } | null = null;

    const workflow = createStrandsDurableWorkflow({
      model,
      tools: {
        deploy_prod: async () => {
          const run = this.runs.get(runId);
          const approvedBy = counters.approvedBy ?? "operator";
          const meta = this.runMeta.get(runId) ?? {};
          delete meta.githubError;
          this.runMeta.set(runId, meta);
          let draftPrUrl: string;
          try {
            draftPrUrl = run
              ? await this.openOrReconcileDraftPr(run, approvedBy)
              : `https://git.example.test/${this.targetRepo.ownerRepo}/pulls/${1500 + this.runSeq}`;
          } catch (err) {
            if (this.githubConnector) {
              const message = err instanceof Error ? err.message : "unknown_error";
              meta.githubError = message;
              delete meta.draftPrUrl;
              this.runMeta.set(runId, meta);
              this.recordConnectorError("github", "openOrReconcileDraftPr", err);
            }
            throw err;
          }
          meta.draftPrUrl = draftPrUrl;
          this.runMeta.set(runId, meta);
          return {
            deployed: true,
            draftPrUrl,
            targetRepo: this.targetRepo.ownerRepo,
            filePath: this.targetRepo.filePath,
          };
        },
      },
      interventions: [approvalGate],
      checkpointStore: this.checkpointStore,
      notifyApprover: async (packet) => {
        lastPending = {
          callbackId: packet.callbackId,
          action: packet.action,
          prompt: packet.prompt,
          scopeRevision: packet.scopeRevision,
        };
      },
    });

    return {
      workflow,
      getPending: () => lastPending,
    };
  }

  private pushNotification(item: Omit<NotificationItem, "id" | "read" | "createdAt">): void {
    this.notifications.unshift({
      id: this.nextId("ntf"),
      read: false,
      createdAt: this.nowIso(),
      ...item,
    });
  }

  private syncCardsStatus(runId: string, status: ApprovalStatus, actorId?: string, note?: string): void {
    for (const msg of this.slackMessages) {
      if (msg.approvalCard && msg.approvalCard.runId === runId) {
        msg.approvalCard.status = status;
        if (actorId) msg.approvalCard.decidedBy = actorId;
        if (note) msg.approvalCard.note = note;
      }
    }
    for (const msg of this.discordMessages) {
      if (msg.embed && msg.embed.runId === runId) {
        msg.embed.status = status;
        msg.embed.color =
          status === "approved"
            ? "#23a55a"
            : status === "rejected" || status === "expired"
              ? "#da373c"
              : status === "revised"
                ? "#f0b232"
                : "#5865f2";
        const statusField = msg.embed.fields.find((f) => f.name === "Status");
        if (statusField) statusField.value = actorId ? `${status} (${actorId})` : status;
      }
    }
    for (const push of this.mobilePushes) {
      if (push.runId === runId && push.requiresAction) {
        push.status = status;
      }
    }
    for (const email of this.emails) {
      if (email.runId === runId && email.category === "approval") {
        email.status = status;
      }
    }
  }

  async startRun(input: StartRunInput): Promise<WorkbenchRunRecord> {
    const prompt = input.prompt.trim();
    if (!prompt) {
      throw new Error("prompt is required");
    }
    const sourceSurface: SurfaceId = input.sourceSurface ?? "projecto-web";
    this.runSeq += 1;
    const runId = `run-${this.runSeq}`;
    const traceId = `trace-${runId}-${crypto.randomUUID().slice(0, 6)}`;
    const sessionId = `sess-${runId}`;
    const now = this.nowIso();

    this.runCallCounters.set(runId, {
      modelCalls: 0,
      requireApproval: input.requireApproval,
    });

    const { workflow, getPending } = this.buildWorkflowForRun(runId);
    const outcome = await this.replayRunner.invoke(sessionId, workflow, {
      traceId,
      sessionId,
      tenantId: "workbench",
      turn: 1,
      prompt,
    });

    const commitLog = this.storage.list(sessionId);
    const counters = this.runCallCounters.get(runId)!;
    const pending = getPending();

    let record: WorkbenchRunRecord;

    const meta = this.runMeta.get(runId) ?? {};
    if (input.sourceContext) {
      meta.linearIssueId = input.sourceContext.linearIssueId;
      meta.linearIssueUuid = input.sourceContext.linearIssueUuid;
      meta.linearIssueUrl = input.sourceContext.linearIssueUrl;
    }
    this.runMeta.set(runId, meta);

    if (outcome.status === "suspended" && pending) {
      this.slackGateway.createPendingApproval({
        runId,
        traceId,
        action: pending.action,
        packet: { prompt, scopeRevision: pending.scopeRevision },
        ttlSeconds: DEFAULT_TTL_SECONDS,
        nowEpochSeconds: this.currentEpochSeconds(),
      });
      const gatewayRecord = this.slackGateway.get(runId)!;

      record = {
        runId,
        traceId,
        sessionId,
        prompt,
        sourceSurface,
        status: "awaiting_approval",
        modelCalls: counters.modelCalls,
        replayedSteps: 0,
        revisionsHandled: 0,
        action: gatewayRecord.action,
        scopeRevision: gatewayRecord.scopeRevision,
        callbackId: pending.callbackId,
        trajectory: [],
        commitLog,
        createdAt: now,
        updatedAt: now,
      };
      this.runs.set(runId, record);

      if (this.slackConnector && this.slackChannelId) {
        try {
          const sent = await this.slackConnector.postApprovalCard({
            runId,
            traceId,
            action: gatewayRecord.action,
            prompt,
            scopeRevision: gatewayRecord.scopeRevision,
            channel: this.slackChannelId,
            targetRepo: this.targetRepo.ownerRepo,
            targetFile: this.targetRepo.filePath,
            sourceUrl: meta.linearIssueUrl,
            ttlSeconds: DEFAULT_TTL_SECONDS,
            nowEpochSeconds: this.currentEpochSeconds(),
          });
          meta.slackChannelId = this.slackChannelId;
          if (sent.ts) {
            meta.slackThreadTs = sent.ts;
          }
          this.runMeta.set(runId, meta);
        } catch (err) {
          this.recordConnectorError("slack", `postApprovalCard(${runId})`, err);
        }
      }

      // Fan out to Slack, Discord, Mobile, Notifications, Email, and Voice
      this.slackMessages.push({
        id: this.nextId("slk"),
        channel: "approvals",
        author: "Iggy Bot",
        role: "bot",
        text: `HITL Approval Requested for *${runId}* (source: ${sourceSurface})`,
        createdAt: now,
        approvalCard: {
          runId,
          action: gatewayRecord.action,
          prompt,
          scopeRevision: gatewayRecord.scopeRevision,
          callbackId: pending.callbackId,
          status: "awaiting_approval",
        },
        threadReplies: [],
      });

      this.discordMessages.push({
        id: this.nextId("dsc"),
        channel: "agent-ops",
        author: "Projecto Relay",
        text: `Pending approval from ${sourceSurface}`,
        createdAt: now,
        embed: {
          title: `Approval Required: ${runId}`,
          description: prompt,
          color: "#f0b232",
          runId,
          action: gatewayRecord.action,
          scopeRevision: gatewayRecord.scopeRevision,
          status: "awaiting_approval",
          fields: [
            { name: "Action", value: gatewayRecord.action, inline: true },
            { name: "Status", value: "awaiting_approval", inline: true },
            { name: "Scope Rev", value: gatewayRecord.scopeRevision.slice(0, 12), inline: true },
          ],
        },
      });

      this.mobilePushes.unshift({
        id: this.nextId("mob"),
        app: "Projecto iOS",
        title: `Approve ${gatewayRecord.action} (${runId})`,
        body: prompt,
        createdAt: now,
        runId,
        requiresAction: true,
        status: "awaiting_approval",
        scopeRevision: gatewayRecord.scopeRevision,
      });

      this.emails.unshift({
        id: this.nextId("eml"),
        to: "operator@example.test",
        from: "approvals@factory.example.test",
        subject: `[Approval Required] ${runId} — ${gatewayRecord.action}`,
        category: "approval",
        preview: prompt.slice(0, 90),
        body: [
          `Run ${runId} (trace ${traceId}) suspended at waitForCallback("${pending.callbackId}").`,
          "",
          `Requested action: ${gatewayRecord.action}`,
          `Prompt: ${prompt}`,
          `Scope revision: ${gatewayRecord.scopeRevision}`,
          `Source surface: ${sourceSurface}`,
          "",
          "Click Approve or Reject below to send a signed callback and replay step 1 at $0.",
        ].join("\n"),
        read: false,
        createdAt: now,
        runId,
        actionScopeRevision: gatewayRecord.scopeRevision,
        status: "awaiting_approval",
      });

      this.pushNotification({
        surface: sourceSurface,
        severity: "approval",
        title: `Approval required for ${runId}`,
        body: `${gatewayRecord.action} suspended waiting for signed callback.`,
        runId,
      });

      this.voiceController.assistantAudioStart(`resp-${runId}`);
      this.voiceTranscriptLog.unshift({
        id: this.nextId("vx"),
        speaker: "assistant",
        text: `Run ${runId} needs approval for ${gatewayRecord.action}. Click Approve in Slack, Mobile, or Email.`,
        outcome: "assistant_announced",
        createdAt: now,
      });
    } else if (outcome.status === "completed") {
      record = {
        runId,
        traceId,
        sessionId,
        prompt,
        sourceSurface,
        status: outcome.result.status === "completed" ? "completed" : outcome.result.status,
        modelCalls: counters.modelCalls,
        replayedSteps: 0,
        revisionsHandled: outcome.result.revisionsHandled,
        output: outcome.result.output,
        reason: outcome.result.reason,
        trajectory: outcome.result.trajectory,
        commitLog,
        createdAt: now,
        updatedAt: now,
      };
      this.runs.set(runId, record);

      this.slackMessages.push({
        id: this.nextId("slk"),
        channel: "eng-factory",
        author: "Iggy Bot",
        role: "bot",
        text: `Completed *${runId}* (no approval needed): ${outcome.result.output}`,
        createdAt: now,
        threadReplies: [],
      });

      this.pushNotification({
        surface: sourceSurface,
        severity: "success",
        title: `Run ${runId} completed`,
        body: outcome.result.output,
        runId,
      });
    } else {
      throw new Error(`Unexpected invoke status for ${runId}: ${outcome.status}`);
    }

    this.emit();
    return { ...record };
  }

  private async openOrReconcileDraftPr(
    run: WorkbenchRunRecord,
    approvedBy: string,
  ): Promise<string> {
    if (!this.githubConnector) {
      return `https://git.example.test/${this.targetRepo.ownerRepo}/pulls/${1500 + this.runSeq}`;
    }

    const branch = `iggy/${run.traceId}`;
    const existing = await this.githubConnector.findExistingPrByBranch(branch);
    if (existing) {
      return existing.url;
    }

    const sanitizedActor = approvedBy.replace(/[^A-Za-z0-9._-]/g, "");
    const traceComment = `<!-- factory-trace: ${run.traceId} | run: ${run.runId} | approved-by: ${sanitizedActor} -->`;
    await this.githubConnector.prepareDraftBranch({
      branch,
      base: this.targetRepo.baseBranch,
      filePath: this.targetRepo.filePath,
      commitMessage: `chore(factory): prepare draft change for ${run.runId} (${run.traceId})`,
      transformContent: (existingContent) => {
        if (existingContent.includes(run.traceId)) {
          return existingContent;
        }
        const closingIdx = existingContent.lastIndexOf("</html>");
        if (closingIdx >= 0) {
          return `${existingContent.slice(0, closingIdx)}${traceComment}\n${existingContent.slice(closingIdx)}`;
        }
        return `${existingContent.trimEnd()}\n${traceComment}\n`;
      },
    });

    const meta = this.runMeta.get(run.runId);
    const pr = await this.githubConnector.openDraftPr({
      branch,
      base: this.targetRepo.baseBranch,
      title: `[Draft] ${run.prompt.slice(0, 72)}`,
      body: [
        `Automated **draft-only** PR opened after signed Slack approval (ADR 0001).`,
        "",
        `- **Run:** \`${run.runId}\``,
        `- **Trace:** \`${run.traceId}\``,
        `- **Target:** \`${this.targetRepo.ownerRepo}\` (\`${this.targetRepo.filePath}\`)`,
        `- **Approved by:** \`${approvedBy}\``,
        meta?.linearIssueUrl ? `- **Linear:** ${meta.linearIssueUrl}` : "",
        "",
        "> Zero-merge invariant: automated connectors only open draft PRs; a human operator must review and merge.",
      ]
        .filter(Boolean)
        .join("\n"),
    });
    return pr.url;
  }

  private recordConnectorError(connector: string, operation: string, err: unknown): void {
    const message = err instanceof Error ? err.message : "unknown_error";
    const now = this.nowIso();
    this.slackMessages.push({
      id: this.nextId("slk"),
      channel: "ops-alerts",
      author: "Connector Monitor",
      role: "system",
      text: `${connector} error in ${operation}: ${message}`,
      createdAt: now,
      threadReplies: [],
    });
    this.pushNotification({
      surface: "projecto-web",
      severity: "warning",
      title: `${connector} error (${operation})`,
      body: message,
    });
  }

  private async completeApprovalResume(input: {
    run: WorkbenchRunRecord;
    decision: "approved" | "rejected" | "revised";
    actorId: string;
    surface: SurfaceId;
    note?: string;
  }): Promise<void> {
    const { run, decision, actorId, surface, note } = input;
    const now = this.nowIso();
    const counters = this.runCallCounters.get(run.runId)!;
    const priorModelCalls = counters.modelCalls;
    counters.approvedBy = actorId;

    await this.replayRunner.deliverCallback(run.sessionId, run.callbackId!, {
      approved: decision === "approved",
      decision,
      decidedBy: actorId,
      scopeRevision: `rev-${run.runId}`,
      note,
    });

    const { workflow } = this.buildWorkflowForRun(run.runId);
    const resumed = await this.replayRunner.invoke(run.sessionId, workflow, {
      traceId: run.traceId,
      sessionId: run.sessionId,
      tenantId: "workbench",
      turn: 1,
      prompt: run.prompt,
    });

    const commitLog = this.storage.list(run.sessionId);
    const step1Replayed = commitLog.some((e) => e.kind === "step" && e.name === "model-iter-1");

    run.modelCalls = counters.modelCalls;
    run.replayedSteps = step1Replayed ? run.replayedSteps + 1 : run.replayedSteps;
    run.commitLog = commitLog;
    run.updatedAt = now;

    let githubFailed = false;
    if (resumed.status === "completed") {
      run.status =
        decision === "revised"
          ? "revised"
          : resumed.result.status === "completed"
            ? "approved"
            : "rejected";
      run.output = resumed.result.output;
      run.reason = resumed.result.reason;
      run.revisionsHandled = resumed.result.revisionsHandled;
      run.trajectory = resumed.result.trajectory;

      if (decision === "approved") {
        const metaForPr = this.runMeta.get(run.runId);
        const deployError = resumed.result.trajectory.some(
          (step) => step.toolName === "deploy_prod" && step.status === "error",
        );
        if (this.githubConnector) {
          if (!metaForPr?.draftPrUrl || metaForPr.githubError || deployError) {
            githubFailed = true;
            run.status = "failed";
            run.draftPrUrl = undefined;
            run.reason = metaForPr?.githubError ?? "github_draft_pr_failed";
          } else {
            run.draftPrUrl = metaForPr.draftPrUrl;
          }
        } else {
          run.draftPrUrl =
            metaForPr?.draftPrUrl ??
            `https://git.example.test/${this.targetRepo.ownerRepo}/pulls/${1500 + this.runSeq}`;
        }
      }
    }

    const cardStatus: ApprovalStatus = githubFailed ? "failed" : decision;
    this.syncCardsStatus(run.runId, cardStatus, actorId, note);

    const cardMsg = this.slackMessages.find((m) => m.approvalCard?.runId === run.runId);
    const replyText = githubFailed
      ? `Approved by ${actorId} via ${surface}, but GitHub draft PR creation failed: ${run.reason}`
      : decision === "approved"
        ? `Approved by ${actorId} via ${surface}. Replayed step 1 at $0 (modelCalls: ${priorModelCalls} -> ${run.modelCalls}). Draft PR: ${run.draftPrUrl}`
        : decision === "revised"
          ? `Revision requested by ${actorId} via ${surface}: "${note ?? "Switch to canary rollout"}". Agent self-healed on next turn.`
          : `Rejected by ${actorId} via ${surface}. Tool execution halted cleanly.`;
    cardMsg?.threadReplies.push({
      id: this.nextId("thr"),
      author: "Iggy Bot",
      text: replyText,
      createdAt: now,
    });

    this.discordMessages.push({
      id: this.nextId("dsc"),
      channel: decision === "approved" && !githubFailed ? "deployments" : "agent-ops",
      author: "Projecto Relay",
      text: `${run.runId} ${githubFailed ? "failed" : decision} by ${actorId} (via ${surface})`,
      createdAt: now,
    });

    if (decision === "approved" && !githubFailed) {
      this.emails.unshift({
        id: this.nextId("eml"),
        to: "operator@example.test",
        from: "factory@factory.example.test",
        subject: `[Draft PR Opened] ${run.runId} ready for review`,
        category: "pr",
        preview: `${run.draftPrUrl} — zero-merge invariant enforced`,
        body: [
          `Run ${run.runId} resumed cleanly after signed approval from ${actorId} (${surface}).`,
          `• Durable replay: model-iter-1 replayed from write-ahead log (total model calls: ${run.modelCalls})`,
          `• Target: ${this.targetRepo.ownerRepo} (${this.targetRepo.filePath})`,
          `• Draft PR: ${run.draftPrUrl}`,
          "• Note: Automated merge is disabled — human operator merges manually.",
        ].join("\n"),
        read: false,
        createdAt: now,
        runId: run.runId,
        status: "approved",
      });
    }

    const meta = this.runMeta.get(run.runId);
    if (this.slackConnector && (meta?.slackChannelId || this.slackChannelId)) {
      try {
        await this.slackConnector.postMessage(
          meta?.slackChannelId ?? this.slackChannelId,
          replyText,
          meta?.slackThreadTs,
        );
      } catch (err) {
        this.recordConnectorError("slack", `postMessage(${run.runId})`, err);
      }
    }

    if (decision === "approved" && !githubFailed && run.draftPrUrl && meta?.linearIssueId && this.linearConnector) {
      const linearConn = this.linearConnector;
      const targetIssueId = meta.linearIssueUuid ?? meta.linearIssueId;
      try {
        await this.linearCoordinator.notifyDraftPrOpened({
          issueId: meta.linearIssueId,
          prUrl: run.draftPrUrl,
          traceId: run.traceId,
          postLinearComment: async (_id, body) => {
            await linearConn.postComment(targetIssueId, body);
          },
        });
      } catch (err) {
        this.recordConnectorError("linear", `notifyDraftPrOpened(${meta.linearIssueId})`, err);
      }
    }

    this.pushNotification({
      surface,
      severity: githubFailed
        ? "warning"
        : decision === "approved"
          ? "success"
          : decision === "revised"
            ? "warning"
            : "info",
      title: githubFailed ? `${run.runId} failed (${actorId})` : `${run.runId} ${decision} (${actorId})`,
      body: replyText,
      runId: run.runId,
    });

    this.emit();
  }

  async decideApproval(input: DecideApprovalInput): Promise<{
    accepted: boolean;
    reason?: string;
    run?: WorkbenchRunRecord;
  }> {
    const run = this.runs.get(input.runId);
    const gatewayRec = this.slackGateway.get(input.runId);
    const surface: SurfaceId = input.sourceSurface ?? "slack";

    if (!run || !gatewayRec) {
      return { accepted: false, reason: "run_not_found" };
    }

    if (this.isLiveConnectorMode()) {
      this.recordSecurityRejection(
        input.runId,
        input.actorId,
        surface,
        "synthetic_approval_disabled_in_live_mode",
      );
      return { accepted: false, reason: "synthetic_approval_disabled_in_live_mode", run: { ...run } };
    }

    const nowEpoch = this.currentEpochSeconds();
    const payload = {
      runId: input.runId,
      actorId: input.actorId,
      decision: (input.decision === "revised" ? "rejected" : input.decision) as "approved" | "rejected",
      action: gatewayRec.action,
      scopeRevision: gatewayRec.scopeRevision,
      deliveryId: this.nextId("dlv"),
    };
    const rawBody = JSON.stringify(payload);
    const validSig = computeSlackSignature(this.slackSigningSecret, nowEpoch, rawBody);
    const signatureHeader = input.tamperSignature ? "v0=deadbeef0000forged" : validSig;

    if (input.decision === "revised") {
      const sigCheck = verifySlackSignature({
        signingSecret: this.slackSigningSecret,
        timestampSeconds: nowEpoch,
        rawBody,
        signatureHeader,
        nowEpochSeconds: nowEpoch,
      });
      if (!sigCheck.ok) {
        this.recordSecurityRejection(input.runId, input.actorId, surface, sigCheck.reason);
        return { accepted: false, reason: sigCheck.reason, run: { ...run } };
      }
      if (!this.approverAllowlist.includes(input.actorId)) {
        this.recordSecurityRejection(input.runId, input.actorId, surface, "approver_not_allowed");
        return { accepted: false, reason: "approver_not_allowed", run: { ...run } };
      }
    } else {
      const outcome = this.slackGateway.handleSignedSlackAction({
        signingSecret: this.slackSigningSecret,
        approverAllowlist: this.approverAllowlist,
        timestampSeconds: nowEpoch,
        rawBody,
        signatureHeader,
        payload,
        nowEpochSeconds: nowEpoch,
      });
      if (!outcome.accepted) {
        this.recordSecurityRejection(
          input.runId,
          input.actorId,
          surface,
          outcome.reason ?? "rejected_by_gateway",
        );
        return { accepted: false, reason: outcome.reason, run: { ...run } };
      }
    }

    await this.completeApprovalResume({
      run,
      decision: input.decision,
      actorId: input.actorId,
      surface,
      note: input.note,
    });
    return { accepted: true, run: { ...run } };
  }

  private recordSecurityRejection(
    runId: string,
    actorId: string,
    surface: SurfaceId,
    reason: string,
  ): void {
    const now = this.nowIso();
    this.slackMessages.push({
      id: this.nextId("slk"),
      channel: "ops-alerts",
      author: "Guardrails",
      role: "system",
      text: `BLOCKED approval on *${runId}* from \`${actorId}\` via ${surface}: \`${reason}\`. Durable run remains suspended.`,
      createdAt: now,
      threadReplies: [],
    });
    this.pushNotification({
      surface,
      severity: "security",
      title: `Blocked approval on ${runId}`,
      body: `Reason: ${reason} (actor: ${actorId}). Run remained suspended.`,
      runId,
    });
    this.emit();
  }

  async triggerLinearIntake(input: LinearIntakeInput = {}): Promise<{
    accepted: boolean;
    created: boolean;
    duplicate: boolean;
    run?: WorkbenchRunRecord;
    reason?: string;
  }> {
    const issueId = (input.issueId ?? "LIN-404").trim();
    const title = (input.title ?? "Fix auth middleware retry race & deploy").trim();
    const labels = input.labels ?? ["factory-ready", "high-risk"];
    const event = {
      issueId,
      issueUrl: `https://linear.app/projecto/issue/${issueId}`,
      title,
      labels,
    };
    const rawBody = JSON.stringify(event);
    const sig = computeHmacSha256Hex(SYNTHETIC_LINEAR_SECRET, rawBody);

    let createdRun: WorkbenchRunRecord | undefined;
    const outcome = await this.linearCoordinator.handleIssueLabelEvent({
      webhookSecret: SYNTHETIC_LINEAR_SECRET,
      rawBody,
      signatureHeader: sig,
      event,
      triggerLabel: "factory-ready",
      createRun: async ({ title: issueTitle }) => {
        createdRun = await this.startRun({
          prompt: `[Linear ${issueId}] ${issueTitle}`,
          sourceSurface: "projecto-web",
          requireApproval: true,
        });
        return {
          runId: createdRun.runId,
          traceId: createdRun.traceId,
          status: "awaiting_approval",
          source: {
            kind: "linear",
            externalId: issueId,
            url: event.issueUrl,
          },
          slackApprovalUrl: `https://slack.example.test/archives/approvals/${createdRun.runId}`,
        };
      },
      postLinearComment: (id, body) => {
        this.slackMessages.push({
          id: this.nextId("slk"),
          channel: "eng-factory",
          author: "Linear Bridge",
          role: "bot",
          text: `Commented on *${id}*: ${body}`,
          createdAt: this.nowIso(),
          threadReplies: [],
        });
      },
    });

    this.emit();
    return {
      accepted: outcome.accepted,
      created: outcome.created,
      duplicate: outcome.duplicate,
      run: createdRun ?? (outcome.run ? this.runs.get(outcome.run.runId) : undefined),
      reason: outcome.reason,
    };
  }

  /**
   * Handles a real Slack interactive webhook (`application/x-www-form-urlencoded` `payload=...`
   * or JSON) verified against `x-slack-signature` + `x-slack-request-timestamp`.
   */
  async handleRawSlackWebhook(input: {
    rawBody: string;
    timestampSeconds: number;
    signatureHeader: string | undefined;
    signingSecret?: string;
    nowEpochSeconds?: number;
  }): Promise<{
    accepted: boolean;
    signatureValid: boolean;
    reason?: string;
    actorId?: string;
    runId?: string;
    responseUrl?: string;
    ephemeralText?: string;
    run?: WorkbenchRunRecord;
  }> {
    const signingSecret = input.signingSecret ?? this.slackSigningSecret;
    const nowEpoch = input.nowEpochSeconds ?? Math.floor(Date.now() / 1000);
    const envelope = parseSlackInteractiveEnvelope(input.rawBody);
    const { payload } = envelope;
    const run = this.runs.get(payload.runId);
    const surface: SurfaceId = "slack";

    const sigCheck = verifySlackSignature({
      signingSecret,
      timestampSeconds: input.timestampSeconds,
      rawBody: input.rawBody,
      signatureHeader: input.signatureHeader,
      nowEpochSeconds: nowEpoch,
    });
    if (!sigCheck.ok) {
      this.recordSecurityRejection(payload.runId || "unknown", payload.actorId || "unknown", surface, sigCheck.reason);
      return {
        accepted: false,
        signatureValid: false,
        reason: sigCheck.reason,
        actorId: payload.actorId,
        runId: payload.runId,
        ...(run ? { run: { ...run } } : {}),
      };
    }
    if (!run) {
      return {
        accepted: false,
        signatureValid: true,
        reason: "run_not_found",
        actorId: payload.actorId,
        runId: payload.runId,
        responseUrl: envelope.responseUrl,
        ephemeralText: `Run \`${payload.runId}\` was not found in the active workbench session.`,
      };
    }

    if (envelope.channelId || envelope.messageTs) {
      const meta = this.runMeta.get(run.runId) ?? {};
      if (envelope.channelId) meta.slackChannelId = envelope.channelId;
      if (envelope.messageTs) meta.slackThreadTs = envelope.messageTs;
      this.runMeta.set(run.runId, meta);
    }

    const outcome = this.slackGateway.handleSignedSlackAction({
      signingSecret,
      approverAllowlist: this.approverAllowlist,
      timestampSeconds: input.timestampSeconds,
      rawBody: input.rawBody,
      signatureHeader: input.signatureHeader,
      payload,
      nowEpochSeconds: nowEpoch,
    });
    if (!outcome.accepted) {
      const reason = outcome.reason ?? "rejected_by_gateway";
      this.recordSecurityRejection(payload.runId, payload.actorId, surface, reason);
      if (this.slackConnector && (envelope.channelId || this.slackAlertChannelId)) {
        try {
          await this.slackConnector.postMessage(
            envelope.channelId ?? this.slackAlertChannelId,
            `BLOCKED approval on \`${payload.runId}\` from <@${payload.actorId}>: \`${reason}\` (run remains \`awaiting_approval\`).`,
            envelope.messageTs,
          );
        } catch (err) {
          this.recordConnectorError("slack", `postRejectionAlert(${payload.runId})`, err);
        }
      }
      return {
        accepted: false,
        signatureValid: true,
        reason,
        actorId: payload.actorId,
        runId: payload.runId,
        responseUrl: envelope.responseUrl,
        ephemeralText: `Blocked (\`${reason}\`): <@${payload.actorId}> is not permitted to approve \`${payload.runId}\`. Run remains \`awaiting_approval\`.`,
        run: { ...run },
      };
    }

    if (outcome.shouldTriggerWork || payload.decision === "rejected") {
      const resumeWork = () =>
        this.completeApprovalResume({
          run,
          decision: payload.decision,
          actorId: payload.actorId,
          surface,
        });

      if (envelope.responseUrl) {
        // Real Slack interactive requests require an HTTP 200 ACK within 3 seconds.
        void resumeWork().catch((err) => {
          this.recordConnectorError("workbench", `asyncResume(${run.runId})`, err);
          this.emit();
        });
        return {
          accepted: true,
          signatureValid: true,
          actorId: payload.actorId,
          runId: payload.runId,
          responseUrl: envelope.responseUrl,
          ephemeralText:
            payload.decision === "approved"
              ? `Approved \`${run.runId}\` by <@${payload.actorId}> — resuming durable run and opening Draft PR on \`${this.targetRepo.ownerRepo}\`.`
              : `Rejected \`${run.runId}\` by <@${payload.actorId}> — halting execution cleanly.`,
          run: { ...run },
        };
      }

      await resumeWork();
    }

    return {
      accepted: true,
      signatureValid: true,
      actorId: payload.actorId,
      runId: payload.runId,
      run: { ...run },
    };
  }

  /**
   * Handles a real signed Linear webhook verified against `linear-signature`.
   */
  async handleRawLinearWebhook(input: {
    rawBody: string;
    signatureHeader: string | undefined;
    webhookSecret?: string;
  }): Promise<{
    accepted: boolean;
    signatureValid: boolean;
    created: boolean;
    duplicate: boolean;
    run?: WorkbenchRunRecord;
    reason?: string;
  }> {
    const secret = input.webhookSecret ?? this.linearWebhookSecret;
    if (!verifyHmacSha256Hex(secret, input.rawBody, input.signatureHeader)) {
      return {
        accepted: false,
        signatureValid: false,
        created: false,
        duplicate: false,
        reason: "invalid_signature",
      };
    }

    const parsed = JSON.parse(input.rawBody || "{}") as {
      type?: string;
      action?: string;
      url?: string;
      issueId?: string;
      issueUrl?: string;
      title?: string;
      labels?: string[];
      data?: {
        id?: string;
        identifier?: string;
        url?: string;
        title?: string;
        labels?: Array<{ name?: string } | string>;
      };
    };
    if (parsed.type && parsed.type !== "Issue") {
      return {
        accepted: true,
        signatureValid: true,
        created: false,
        duplicate: false,
        reason: "ignored_non_issue_event",
      };
    }
    if (parsed.action === "remove") {
      return {
        accepted: true,
        signatureValid: true,
        created: false,
        duplicate: false,
        reason: "ignored_issue_removed",
      };
    }

    const issueUuid = parsed.data?.id;
    const issueId = parsed.issueId ?? parsed.data?.identifier ?? parsed.data?.id ?? "LIN-WEBHOOK";
    const issueUrl =
      parsed.issueUrl ??
      parsed.data?.url ??
      parsed.url ??
      `https://linear.app/projecto/issue/${issueId}`;
    const title = parsed.title ?? parsed.data?.title ?? "Linear factory request";
    const labels = Array.isArray(parsed.labels)
      ? parsed.labels
      : (parsed.data?.labels ?? [])
          .map((l) => (typeof l === "string" ? l : (l.name ?? "")))
          .filter(Boolean);

    let createdRun: WorkbenchRunRecord | undefined;
    const outcome = await this.linearCoordinator.handleIssueLabelEvent({
      webhookSecret: secret,
      rawBody: input.rawBody,
      signatureHeader: input.signatureHeader,
      event: { issueId, issueUrl, title, labels },
      triggerLabel: this.linearTriggerLabel,
      createRun: async ({ title: issueTitle }) => {
        createdRun = await this.startRun({
          prompt: `[Linear ${issueId}] ${issueTitle}`,
          sourceSurface: "projecto-web",
          requireApproval: true,
          sourceContext: {
            linearIssueId: issueId,
            linearIssueUuid: issueUuid,
            linearIssueUrl: issueUrl,
          },
        });
        return {
          runId: createdRun.runId,
          traceId: createdRun.traceId,
          status: "awaiting_approval",
          source: { kind: "linear", externalId: issueId, url: issueUrl },
          slackApprovalUrl: `https://slack.example.test/archives/approvals/${createdRun.runId}`,
        };
      },
      postLinearComment: async (id, body) => {
        this.slackMessages.push({
          id: this.nextId("slk"),
          channel: "eng-factory",
          author: "Linear Bridge",
          role: "bot",
          text: `Commented on *${id}*: ${body}`,
          createdAt: this.nowIso(),
          threadReplies: [],
        });
        if (this.linearConnector) {
          try {
            await this.linearConnector.postComment(issueUuid ?? id, body);
          } catch (err) {
            this.recordConnectorError("linear", `postComment(${id})`, err);
          }
        }
      },
    });
    this.emit();
    return {
      accepted: outcome.accepted,
      signatureValid: true,
      created: outcome.created,
      duplicate: outcome.duplicate,
      run: createdRun ?? (outcome.run ? this.runs.get(outcome.run.runId) : undefined),
      reason: outcome.reason,
    };
  }

  async sweepExpiredApprovals(): Promise<{ expiredIds: string[] }> {
    this.syntheticTimeOffsetSeconds += DEFAULT_TTL_SECONDS + 60;
    const expiredIds = await this.slackGateway.sweepExpiredApprovals(
      this.currentEpochSeconds(),
      (ev) => {
        const now = this.nowIso();
        const run = this.runs.get(ev.runId);
        if (run) {
          run.status = "expired";
          run.updatedAt = now;
        }
        this.syncCardsStatus(ev.runId, "expired");
        this.slackMessages.push({
          id: this.nextId("slk"),
          channel: "ops-alerts",
          author: "Guardrails",
          role: "system",
          text: `Approval timeout: *${ev.runId}* (trace ${ev.traceId}) expired after TTL.`,
          createdAt: now,
          threadReplies: [],
        });
        this.emails.unshift({
          id: this.nextId("eml"),
          to: "operator@example.test",
          from: "alerts@factory.example.test",
          subject: `[Expired] Approval timeout on ${ev.runId}`,
          category: "timeout",
          preview: `Run ${ev.runId} expired without signed approval.`,
          body: `Approval window expired for ${ev.runId} (trace ${ev.traceId}). Re-submit a new run when ready.`,
          read: false,
          createdAt: now,
          runId: ev.runId,
          status: "expired",
        });
        this.pushNotification({
          surface: "slack",
          severity: "warning",
          title: `Approval expired: ${ev.runId}`,
          body: `TTL exceeded for trace ${ev.traceId}.`,
          runId: ev.runId,
        });
      },
    );
    this.emit();
    return { expiredIds };
  }

  handleVoiceAction(input: VoiceActionInput): {
    snapshot: ReturnType<LocalRealtimeVoiceController["snapshot"]>;
    outcome?: string;
    blockedMutation?: boolean;
    error?: string;
  } {
    const now = this.nowIso();
    switch (input.action) {
      case "preset":
        this.voiceController.setPreset(input.preset);
        this.voiceTranscriptLog.unshift({
          id: this.nextId("vx"),
          speaker: "system",
          text: `Turn-taking preset switched to "${input.preset}".`,
          outcome: "preset_changed",
          createdAt: now,
        });
        this.emit();
        return { snapshot: this.voiceController.snapshot(), outcome: "preset_changed" };

      case "ptt_down":
        this.voiceController.pttDown();
        return { snapshot: this.voiceController.snapshot(), outcome: "listening_ptt" };

      case "ptt_up":
        this.voiceController.pttUp();
        return { snapshot: this.voiceController.snapshot(), outcome: "idle" };

      case "speak_start":
        this.voiceController.assistantAudioStart(`resp-${crypto.randomUUID().slice(0, 6)}`);
        this.voiceTranscriptLog.unshift({
          id: this.nextId("vx"),
          speaker: "assistant",
          text: input.text ?? "Reading deployment summary aloud — try 'yeah' or 'wait stop now'.",
          outcome: "speaking",
          createdAt: now,
        });
        this.emit();
        return { snapshot: this.voiceController.snapshot(), outcome: "speaking" };

      case "speak_end":
        this.voiceController.assistantAudioEnd();
        return { snapshot: this.voiceController.snapshot(), outcome: "idle" };

      case "interrupt":
        this.voiceController.interrupt();
        this.voiceTranscriptLog.unshift({
          id: this.nextId("vx"),
          speaker: "system",
          text: "Playback interrupted and flushed.",
          outcome: "interrupted",
          createdAt: now,
        });
        this.emit();
        return { snapshot: this.voiceController.snapshot(), outcome: "interrupted" };

      case "transcript": {
        const text = input.text.trim();
        const result = this.voiceController.onUserTranscript(text, true);
        let blockedMutation = false;
        let error: string | undefined;

        if (VOICE_MUTATION_RE.test(text)) {
          try {
            assertVoiceMutationBlocked(result.authority, "spoken_mutation");
          } catch (err) {
            blockedMutation = true;
            this.blockedMutationCount += 1;
            error = err instanceof Error ? err.message : "spoken_authority_blocked";
            const pendingRun = [...this.runs.values()].find((r) => r.status === "awaiting_approval");
            const handoffTarget = pendingRun ? `run *${pendingRun.runId}*` : "a new request";
            this.slackMessages.push({
              id: this.nextId("slk"),
              channel: "approvals",
              author: "Voice Handoff",
              role: "bot",
              text: `Voice requested handoff for ${handoffTarget} ("${text}"). Spoken turns carry zero authority (ADR 0001) — tap Approve here or on Mobile to sign.`,
              createdAt: now,
              threadReplies: [],
            });
            this.mobilePushes.unshift({
              id: this.nextId("mob"),
              app: "Slack Mobile",
              title: pendingRun ? `Tap to approve ${pendingRun.runId}` : "Voice approval handoff",
              body: `Voice blocked: "${text}". Confirm with a signed tap.`,
              createdAt: now,
              runId: pendingRun?.runId,
              requiresAction: Boolean(pendingRun),
              status: pendingRun ? "awaiting_approval" : undefined,
              scopeRevision: pendingRun?.scopeRevision,
            });
            this.pushNotification({
              surface: "voice",
              severity: "security",
              title: "Spoken mutation blocked (ADR 0001) — handed off to Slack",
              body: `"${text}" has authority=spoken_untrusted. Sent handoff card to Slack #approvals and Mobile.`,
              runId: pendingRun?.runId,
            });
            if (this.slackConnector && this.slackChannelId) {
              const pendingMeta = pendingRun ? this.runMeta.get(pendingRun.runId) : undefined;
              void this.slackConnector
                .postMessage(
                  pendingMeta?.slackChannelId ?? this.slackChannelId,
                  `Voice requested handoff for ${handoffTarget} ("${text}"). Spoken turns carry zero authority (ADR 0001) — tap Approve on the card above.`,
                  pendingMeta?.slackThreadTs,
                )
                .catch((err) => {
                  this.recordConnectorError("slack", "voiceHandoff", err);
                  this.emit();
                });
            }
          }
        }

        this.voiceTranscriptLog.unshift({
          id: this.nextId("vx"),
          speaker: "user",
          text,
          outcome: blockedMutation ? "spoken_authority_blocked" : result.reason,
          bargeInTriggered: result.bargeInTriggered,
          blockedMutation,
          createdAt: now,
        });
        this.emit();
        return {
          snapshot: this.voiceController.snapshot(),
          outcome: blockedMutation ? "spoken_authority_blocked" : result.reason,
          blockedMutation,
          error,
        };
      }
    }
  }

  postChannelMessage(input: {
    surface: "slack" | "discord";
    channel: string;
    author?: string;
    text: string;
  }): void {
    const text = input.text.trim();
    if (!text) return;
    const now = this.nowIso();
    if (input.surface === "slack") {
      const ch = (
        ["approvals", "ops-alerts", "eng-factory"].includes(input.channel)
          ? input.channel
          : "approvals"
      ) as SlackChannel;
      this.slackMessages.push({
        id: this.nextId("slk"),
        channel: ch,
        author: input.author ?? "ops-lead",
        role: "human",
        text,
        createdAt: now,
        threadReplies: [],
      });
    } else {
      const ch = (
        ["agent-ops", "deployments"].includes(input.channel) ? input.channel : "agent-ops"
      ) as DiscordChannel;
      this.discordMessages.push({
        id: this.nextId("dsc"),
        channel: ch,
        author: input.author ?? "ops-lead",
        text,
        createdAt: now,
      });
    }
    this.emit();
  }

  addMemory(input: { namespace: string; text: string; source?: SurfaceId }): MemoryNote {
    const note: MemoryNote = {
      id: this.nextId("mem"),
      namespace: input.namespace.trim() || "general",
      text: input.text.trim(),
      source: input.source ?? "projecto-web",
      createdAt: this.nowIso(),
    };
    this.memory.unshift(note);
    this.emit();
    return note;
  }

  markNotificationsRead(id?: string): void {
    for (const n of this.notifications) {
      if (!id || n.id === id) {
        n.read = true;
      }
    }
    this.emit();
  }
}
