import crypto from "node:crypto";
import {
  LinearIntakeCoordinator,
  LocalRealtimeVoiceController,
  SlackApprovalGateway,
  assertVoiceMutationBlocked,
  computeHmacSha256Hex,
  computeSlackSignature,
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
  parseSlackInteractivePayload,
  resolveModelAdapterFromEnv,
  type PiDurableEntry,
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
export type ApprovalStatus = "awaiting_approval" | "approved" | "rejected" | "revised" | "expired";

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
const APPROVER_ALLOWLIST = ["ops-lead", "sec-reviewer"] as const;
const APPROVAL_TRIGGER_RE = /\b(deploy|release|ship|publish|merge|rotate|delete|prod)\b/i;
const VOICE_MUTATION_RE = /\b(deploy|approve|merge|ship|publish|delete|rotate)\b/i;
const DEFAULT_TTL_SECONDS = 3600;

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
  private readonly runCallCounters = new Map<string, { modelCalls: number; requireApproval?: boolean }>();
  private readonly mobilePushes: MobilePushItem[] = [];
  private readonly voiceTranscriptLog: VoiceTranscriptEntry[] = [];
  private readonly notifications: NotificationItem[] = [];
  private readonly emails: EmailMessage[] = [];
  private readonly memory: MemoryNote[] = [];

  private readonly liveModelLane: { provider: string; modelName: string; adapter: ModelAdapter } | null;
  private blockedMutationCount = 0;
  private syntheticEpochSeconds = Math.floor(Date.now() / 1000);
  private runSeq = 0;

  constructor(options: { useLiveModel?: boolean } = {}) {
    const shouldUseLive = options.useLiveModel ?? process.env.USE_LIVE_MODEL === "1";
    const resolved = shouldUseLive ? resolveModelAdapterFromEnv(process.env) : null;
    this.liveModelLane = resolved
      ? { provider: resolved.provider, modelName: resolved.modelName, adapter: resolved.adapter }
      : null;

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
        text: "HMAC verification & allowlist enforcement active (allowed approvers: ops-lead, sec-reviewer).",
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
      approverAllowlist: [...APPROVER_ALLOWLIST],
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
        deploy_prod: async () => ({
          deployed: true,
          draftPrUrl: `https://git.example.test/org/sandbox-repo/pulls/${1500 + this.runSeq}`,
        }),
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

    if (outcome.status === "suspended" && pending) {
      this.slackGateway.createPendingApproval({
        runId,
        traceId,
        action: pending.action,
        packet: { prompt, scopeRevision: pending.scopeRevision },
        ttlSeconds: DEFAULT_TTL_SECONDS,
        nowEpochSeconds: this.syntheticEpochSeconds,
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

  async decideApproval(input: DecideApprovalInput): Promise<{
    accepted: boolean;
    reason?: string;
    run?: WorkbenchRunRecord;
  }> {
    const run = this.runs.get(input.runId);
    const gatewayRec = this.slackGateway.get(input.runId);
    const now = this.nowIso();
    const surface: SurfaceId = input.sourceSurface ?? "slack";

    if (!run || !gatewayRec) {
      return { accepted: false, reason: "run_not_found" };
    }

    const payload = {
      runId: input.runId,
      actorId: input.actorId,
      decision: (input.decision === "revised" ? "rejected" : input.decision) as "approved" | "rejected",
      action: gatewayRec.action,
      scopeRevision: gatewayRec.scopeRevision,
      deliveryId: this.nextId("dlv"),
    };
    const rawBody = JSON.stringify(payload);
    const validSig = computeSlackSignature(SYNTHETIC_SLACK_SECRET, this.syntheticEpochSeconds, rawBody);
    const signatureHeader = input.tamperSignature ? "v0=deadbeef0000forged" : validSig;

    if (input.decision === "revised") {
      const sigCheck = verifySlackSignature({
        signingSecret: SYNTHETIC_SLACK_SECRET,
        timestampSeconds: this.syntheticEpochSeconds,
        rawBody,
        signatureHeader,
        nowEpochSeconds: this.syntheticEpochSeconds,
      });
      if (!sigCheck.ok) {
        this.recordSecurityRejection(input.runId, input.actorId, surface, sigCheck.reason);
        return { accepted: false, reason: sigCheck.reason, run: { ...run } };
      }
      if (!APPROVER_ALLOWLIST.includes(input.actorId as (typeof APPROVER_ALLOWLIST)[number])) {
        this.recordSecurityRejection(input.runId, input.actorId, surface, "approver_not_allowed");
        return { accepted: false, reason: "approver_not_allowed", run: { ...run } };
      }
    } else {
      const outcome = this.slackGateway.handleSignedSlackAction({
        signingSecret: SYNTHETIC_SLACK_SECRET,
        approverAllowlist: APPROVER_ALLOWLIST,
        timestampSeconds: this.syntheticEpochSeconds,
        rawBody,
        signatureHeader,
        payload,
        nowEpochSeconds: this.syntheticEpochSeconds,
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

    // Deliver callback into durable replay runner and resume workflow
    const priorModelCalls = this.runCallCounters.get(run.runId)!.modelCalls;
    await this.replayRunner.deliverCallback(run.sessionId, run.callbackId!, {
      approved: input.decision === "approved",
      decision: input.decision,
      decidedBy: input.actorId,
      scopeRevision: `rev-${run.runId}`,
      note: input.note,
    });

    const { workflow } = this.buildWorkflowForRun(run.runId);
    const resumed = await this.replayRunner.invoke(run.sessionId, workflow, {
      traceId: run.traceId,
      sessionId: run.sessionId,
      tenantId: "workbench",
      turn: 1,
      prompt: run.prompt,
    });

    const updatedCounters = this.runCallCounters.get(run.runId)!;
    const commitLog = this.storage.list(run.sessionId);
    const step1Replayed = commitLog.some((e) => e.kind === "step" && e.name === "model-iter-1");

    run.modelCalls = updatedCounters.modelCalls;
    run.replayedSteps = step1Replayed ? run.replayedSteps + 1 : run.replayedSteps;
    run.commitLog = commitLog;
    run.updatedAt = now;

    if (resumed.status === "completed") {
      run.status =
        input.decision === "revised"
          ? "revised"
          : resumed.result.status === "completed"
            ? "approved"
            : "rejected";
      run.output = resumed.result.output;
      run.reason = resumed.result.reason;
      run.revisionsHandled = resumed.result.revisionsHandled;
      run.trajectory = resumed.result.trajectory;

      if (input.decision === "approved") {
        run.draftPrUrl = `https://git.example.test/org/sandbox-repo/pulls/${1500 + this.runSeq}`;
      }
    }

    this.syncCardsStatus(run.runId, input.decision, input.actorId, input.note);

    // Add Slack thread reply & Discord follow-up
    const cardMsg = this.slackMessages.find((m) => m.approvalCard?.runId === run.runId);
    const replyText =
      input.decision === "approved"
        ? `Approved by ${input.actorId} via ${surface}. Replayed step 1 at $0 (modelCalls: ${priorModelCalls} -> ${run.modelCalls}). Draft PR: ${run.draftPrUrl}`
        : input.decision === "revised"
          ? `Revision requested by ${input.actorId} via ${surface}: "${input.note ?? "Switch to canary rollout"}". Agent self-healed on next turn.`
          : `Rejected by ${input.actorId} via ${surface}. Tool execution halted cleanly.`;
    cardMsg?.threadReplies.push({
      id: this.nextId("thr"),
      author: "Iggy Bot",
      text: replyText,
      createdAt: now,
    });

    this.discordMessages.push({
      id: this.nextId("dsc"),
      channel: input.decision === "approved" ? "deployments" : "agent-ops",
      author: "Projecto Relay",
      text: `${run.runId} ${input.decision} by ${input.actorId} (via ${surface})`,
      createdAt: now,
    });

    if (input.decision === "approved") {
      this.emails.unshift({
        id: this.nextId("eml"),
        to: "operator@example.test",
        from: "factory@factory.example.test",
        subject: `[Draft PR Opened] ${run.runId} ready for review`,
        category: "pr",
        preview: `${run.draftPrUrl} — zero-merge invariant enforced`,
        body: [
          `Run ${run.runId} resumed cleanly after signed approval from ${input.actorId} (${surface}).`,
          `• Durable replay: model-iter-1 replayed from write-ahead log (total model calls: ${run.modelCalls})`,
          `• Draft PR: ${run.draftPrUrl}`,
          "• Note: Automated merge is disabled — human operator merges in CLI or /sdlc.",
        ].join("\n"),
        read: false,
        createdAt: now,
        runId: run.runId,
        status: "approved",
      });
    }

    this.pushNotification({
      surface,
      severity:
        input.decision === "approved"
          ? "success"
          : input.decision === "revised"
            ? "warning"
            : "info",
      title: `${run.runId} ${input.decision} (${input.actorId})`,
      body: replyText,
      runId: run.runId,
    });

    this.emit();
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
  }): Promise<{ accepted: boolean; reason?: string; run?: WorkbenchRunRecord }> {
    const signingSecret = input.signingSecret ?? process.env.SLACK_SIGNING_SECRET ?? SYNTHETIC_SLACK_SECRET;
    const nowEpoch = input.nowEpochSeconds ?? this.syntheticEpochSeconds;
    const payload = parseSlackInteractivePayload(input.rawBody);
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
      return { accepted: false, reason: sigCheck.reason, ...(run ? { run: { ...run } } : {}) };
    }
    if (!run) {
      return { accepted: false, reason: "run_not_found" };
    }

    const outcome = this.slackGateway.handleSignedSlackAction({
      signingSecret,
      approverAllowlist: APPROVER_ALLOWLIST,
      timestampSeconds: input.timestampSeconds,
      rawBody: input.rawBody,
      signatureHeader: input.signatureHeader,
      payload,
      nowEpochSeconds: nowEpoch,
    });
    if (!outcome.accepted) {
      this.recordSecurityRejection(
        payload.runId,
        payload.actorId,
        surface,
        outcome.reason ?? "rejected_by_gateway",
      );
      return { accepted: false, reason: outcome.reason, run: { ...run } };
    }

    if (outcome.shouldTriggerWork || payload.decision === "rejected") {
      await this.replayRunner.deliverCallback(run.sessionId, run.callbackId!, {
        approved: payload.decision === "approved",
        decision: payload.decision,
        decidedBy: payload.actorId,
        scopeRevision: `rev-${run.runId}`,
      });
      const { workflow } = this.buildWorkflowForRun(run.runId);
      const resumed = await this.replayRunner.invoke(run.sessionId, workflow, {
        traceId: run.traceId,
        sessionId: run.sessionId,
        tenantId: "workbench",
        turn: 1,
        prompt: run.prompt,
      });
      const updatedCounters = this.runCallCounters.get(run.runId)!;
      const commitLog = this.storage.list(run.sessionId);
      run.modelCalls = updatedCounters.modelCalls;
      run.replayedSteps += commitLog.some((e) => e.kind === "step" && e.name === "model-iter-1") ? 1 : 0;
      run.commitLog = commitLog;
      run.updatedAt = this.nowIso();
      if (resumed.status === "completed") {
        run.status = resumed.result.status === "completed" ? "approved" : "rejected";
        run.output = resumed.result.output;
        run.reason = resumed.result.reason;
        run.trajectory = resumed.result.trajectory;
        if (payload.decision === "approved") {
          run.draftPrUrl = `https://git.example.test/org/sandbox-repo/pulls/${1500 + this.runSeq}`;
        }
      }
      this.syncCardsStatus(run.runId, payload.decision, payload.actorId);
      this.emit();
    }

    return { accepted: true, run: { ...run } };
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
    created: boolean;
    duplicate: boolean;
    run?: WorkbenchRunRecord;
    reason?: string;
  }> {
    const secret = input.webhookSecret ?? process.env.LINEAR_WEBHOOK_SECRET ?? SYNTHETIC_LINEAR_SECRET;
    const parsed = JSON.parse(input.rawBody || "{}") as {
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
    const issueId = parsed.issueId ?? parsed.data?.identifier ?? parsed.data?.id ?? "LIN-WEBHOOK";
    const issueUrl = parsed.issueUrl ?? parsed.data?.url ?? `https://linear.app/projecto/issue/${issueId}`;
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
          source: { kind: "linear", externalId: issueId, url: issueUrl },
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

  async sweepExpiredApprovals(): Promise<{ expiredIds: string[] }> {
    this.syntheticEpochSeconds += DEFAULT_TTL_SECONDS + 60;
    const expiredIds = await this.slackGateway.sweepExpiredApprovals(
      this.syntheticEpochSeconds,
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
