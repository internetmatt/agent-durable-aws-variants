import {
  LinearIntakeCoordinator,
  SlackApprovalGateway,
  verifyHmacSha256Hex,
  type FactoryIntakeRun,
  type LinearIssueLabelEvent,
  type SlackActionOutcome,
  type SlackApprovalActionPayload,
} from "@agent-durable/contracts";
import type { ToolHandler, ToolSpec } from "@agent-durable/variant-01-strands-harness";
import type { FactoryDraftPr } from "@agent-durable/variant-07-strands-lambda-durable";
import type { GatewayFetch } from "./gateway-adapters.js";
import type { PiCodemodeTool } from "./pi-codemode-adapter.js";

// ─── 1. Slack Connector (Block Kit + Signed Interactive Actions) ─────────────

export interface SlackConnectorOptions {
  botToken: string;
  signingSecret: string;
  approverAllowlist: readonly string[];
  defaultChannel: string;
  gateway?: SlackApprovalGateway;
  apiBaseUrl?: string;
  fetchImpl?: GatewayFetch;
}

export interface SlackApprovalCardPacket {
  runId: string;
  traceId: string;
  action: string;
  prompt: string;
  scopeRevision: string;
  channel?: string;
  targetRepo?: string;
  targetFile?: string;
  sourceUrl?: string;
  ttlSeconds?: number;
  nowEpochSeconds?: number;
}

export interface SlackInteractiveWebhookInput {
  rawBody: string;
  timestampSeconds: number;
  signatureHeader: string | undefined;
  nowEpochSeconds?: number;
  onApprovedCallback?: (
    runId: string,
    payload: SlackApprovalActionPayload,
  ) => Promise<void> | void;
}

export interface SlackInteractiveEnvelope {
  payload: SlackApprovalActionPayload;
  responseUrl?: string;
  channelId?: string;
  messageTs?: string;
  actorName?: string;
}

export function parseSlackInteractiveEnvelope(rawBody: string): SlackInteractiveEnvelope {
  const trimmed = rawBody.trim();
  const parsedJson = trimmed.startsWith("{")
    ? (JSON.parse(trimmed) as Record<string, unknown>)
    : (JSON.parse(new URLSearchParams(trimmed).get("payload") ?? "{}") as Record<string, unknown>);

  const responseUrl =
    typeof parsedJson.response_url === "string" && parsedJson.response_url.trim()
      ? parsedJson.response_url.trim()
      : undefined;
  const channelObj = (parsedJson.channel ?? {}) as { id?: string };
  const messageObj = (parsedJson.message ?? {}) as { ts?: string };
  const userObj = (parsedJson.user ?? {}) as { id?: string; username?: string; name?: string };

  // Support both direct SlackApprovalActionPayload JSON and Slack Block Kit `actions[0].value`
  if (typeof parsedJson.runId === "string" && typeof parsedJson.actorId === "string") {
    return {
      payload: parsedJson as unknown as SlackApprovalActionPayload,
      responseUrl,
      channelId: typeof channelObj.id === "string" ? channelObj.id : undefined,
      messageTs: typeof messageObj.ts === "string" ? messageObj.ts : undefined,
      actorName: typeof userObj.username === "string" ? userObj.username : userObj.name,
    };
  }

  const actions = Array.isArray(parsedJson.actions)
    ? (parsedJson.actions as Array<{ value?: string; action_id?: string }>)
    : [];
  const firstAction = actions[0];
  const valueObj = firstAction?.value
    ? (JSON.parse(firstAction.value) as Record<string, unknown>)
    : {};

  return {
    payload: {
      runId: String(valueObj.runId ?? ""),
      actorId: String(valueObj.actorId ?? userObj.id ?? ""),
      decision: (valueObj.decision === "rejected" ? "rejected" : "approved") as "approved" | "rejected",
      action: String(valueObj.action ?? firstAction?.action_id ?? ""),
      scopeRevision: String(valueObj.scopeRevision ?? ""),
      deliveryId: String(valueObj.deliveryId ?? parsedJson.trigger_id ?? `dlv-${Date.now()}`),
    },
    responseUrl,
    channelId: typeof channelObj.id === "string" ? channelObj.id : undefined,
    messageTs: typeof messageObj.ts === "string" ? messageObj.ts : undefined,
    actorName: typeof userObj.username === "string" ? userObj.username : userObj.name,
  };
}

export function parseSlackInteractivePayload(rawBody: string): SlackApprovalActionPayload {
  return parseSlackInteractiveEnvelope(rawBody).payload;
}

export interface SlackConnector {
  readonly gateway: SlackApprovalGateway;
  postMessage(channel: string, text: string, threadTs?: string): Promise<{ ok: boolean; ts?: string }>;
  postApprovalCard(packet: SlackApprovalCardPacket): Promise<{ ok: boolean; ts?: string; scopeRevision: string }>;
  verifyAndHandleInteractiveAction(input: SlackInteractiveWebhookInput): Promise<SlackActionOutcome>;
}

function trimTrailingSlashes(value: string): string {
  let s = value.trim();
  while (s.endsWith("/")) {
    s = s.slice(0, -1);
  }
  return s;
}

function trimEdgeSlashes(value: string): string {
  let s = value.trim();
  while (s.startsWith("/")) {
    s = s.slice(1);
  }
  while (s.endsWith("/")) {
    s = s.slice(0, -1);
  }
  return s;
}

export function createSlackConnector(options: SlackConnectorOptions): SlackConnector {
  const gateway = options.gateway ?? new SlackApprovalGateway();
  const apiBaseUrl = trimTrailingSlashes(options.apiBaseUrl ?? "https://slack.com/api");
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as GatewayFetch);

  const postSlackApi = async (
    method: string,
    body: Record<string, unknown>,
  ): Promise<{ ok: boolean; ts?: string }> => {
    const res = await fetchImpl(`${apiBaseUrl}/${method}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${options.botToken}`,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`Slack API ${method} HTTP ${res.status}: ${detail.slice(0, 200)}`);
    }
    const data = (await res.json()) as { ok?: boolean; ts?: string; error?: string };
    if (!data.ok) {
      throw new Error(`Slack API ${method} error: ${data.error ?? "unknown_error"}`);
    }
    return { ok: true, ...(data.ts ? { ts: data.ts } : {}) };
  };

  return {
    gateway,
    postMessage: (channel, text, threadTs) =>
      postSlackApi("chat.postMessage", {
        channel,
        text,
        ...(threadTs ? { thread_ts: threadTs } : {}),
      }),

    async postApprovalCard(packet: SlackApprovalCardPacket) {
      const channel = packet.channel ?? options.defaultChannel;
      const nowEpoch = packet.nowEpochSeconds ?? Math.floor(Date.now() / 1000);
      const existing = gateway.get(packet.runId);
      const record =
        existing && existing.status === "awaiting_approval" && existing.action === packet.action
          ? existing
          : gateway.createPendingApproval({
              runId: packet.runId,
              traceId: packet.traceId,
              action: packet.action,
              packet: { prompt: packet.prompt, scopeRevision: packet.scopeRevision },
              ttlSeconds: packet.ttlSeconds ?? 3600,
              nowEpochSeconds: nowEpoch,
            });

      const makeButtonValue = (decision: "approved" | "rejected") =>
        JSON.stringify({
          runId: packet.runId,
          action: record.action,
          scopeRevision: record.scopeRevision,
          decision,
        });

      const targetLine = packet.targetRepo
        ? `\n*Target:* \`${packet.targetRepo}\`${packet.targetFile ? ` (\`${packet.targetFile}\`)` : ""}`
        : "";
      const sourceLine = packet.sourceUrl ? `\n*Source:* <${packet.sourceUrl}|Linear Issue>` : "";

      const result = await postSlackApi("chat.postMessage", {
        channel,
        text: `Approval required for ${packet.runId}: ${packet.action}`,
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `*Approval Required — \`${packet.runId}\`*\n*Action:* \`${record.action}\`${targetLine}${sourceLine}\n${packet.prompt}\n*Scope Rev:* \`${record.scopeRevision}\``,
            },
          },
          {
            type: "actions",
            elements: [
              {
                type: "button",
                style: "primary",
                action_id: "approve_action",
                text: { type: "plain_text", text: "Approve" },
                value: makeButtonValue("approved"),
              },
              {
                type: "button",
                style: "danger",
                action_id: "reject_action",
                text: { type: "plain_text", text: "Reject" },
                value: makeButtonValue("rejected"),
              },
            ],
          },
        ],
      });

      return { ...result, scopeRevision: record.scopeRevision };
    },

    async verifyAndHandleInteractiveAction(input: SlackInteractiveWebhookInput) {
      const payload = parseSlackInteractivePayload(input.rawBody);
      const outcome = gateway.handleSignedSlackAction({
        signingSecret: options.signingSecret,
        approverAllowlist: options.approverAllowlist,
        timestampSeconds: input.timestampSeconds,
        rawBody: input.rawBody,
        signatureHeader: input.signatureHeader,
        payload,
        nowEpochSeconds: input.nowEpochSeconds ?? Math.floor(Date.now() / 1000),
      });

      if (outcome.accepted && outcome.shouldTriggerWork && input.onApprovedCallback) {
        await input.onApprovedCallback(payload.runId, payload);
      }
      return outcome;
    },
  };
}

// ─── 2. GitHub Connector (Strictly Draft-Only — Zero Merge Methods) ──────────

export interface GitHubConnectorOptions {
  token: string;
  /** Repository slug in `owner/repo` format (e.g. `example-org/sandbox-repo`). */
  ownerRepo: string;
  apiBaseUrl?: string;
  fetchImpl?: GatewayFetch;
}

export interface GitHubConnector {
  findExistingPrByBranch(branch: string): Promise<FactoryDraftPr | null>;
  prepareDraftBranch(input: {
    branch: string;
    base?: string;
    filePath: string;
    commitMessage: string;
    transformContent: (existingContent: string) => string;
  }): Promise<{
    branch: string;
    commitSha: string;
    filePath: string;
    createdBranch: boolean;
  }>;
  openDraftPr(input: {
    branch: string;
    base?: string;
    title: string;
    body: string;
  }): Promise<FactoryDraftPr>;
  commentOnIssue(issueNumber: number, body: string): Promise<{ id: number; htmlUrl: string }>;
}

const SLUG_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

function validateOwnerRepo(raw: string): string {
  const cleaned = trimEdgeSlashes(raw);
  const parts = cleaned.split("/");
  if (
    parts.length !== 2 ||
    !SLUG_SEGMENT_RE.test(parts[0] ?? "") ||
    !SLUG_SEGMENT_RE.test(parts[1] ?? "")
  ) {
    throw new Error(`Invalid GitHub ownerRepo slug: "${raw}"`);
  }
  return cleaned;
}

function validateRepoFilePath(rawPath: string): string {
  const cleaned = rawPath.trim();
  if (!cleaned || cleaned.startsWith("/") || cleaned.includes("\\")) {
    throw new Error(`Invalid repository filePath: "${rawPath}"`);
  }
  const segments = cleaned.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    throw new Error(`Invalid repository filePath segment: "${rawPath}"`);
  }
  return cleaned;
}

/**
 * Draft-only GitHub REST connector compatible with `DurableFactoryRunDeps` (variant 07).
 * Deliberately exposes ZERO merge endpoints or methods — human operators alone merge.
 */
export function createGitHubConnector(options: GitHubConnectorOptions): GitHubConnector {
  const ownerRepo = validateOwnerRepo(options.ownerRepo);
  const [owner = ""] = ownerRepo.split("/");
  const apiBaseUrl = trimTrailingSlashes(options.apiBaseUrl ?? "https://api.github.com");
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as GatewayFetch);

  const headers = (): Record<string, string> => ({
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    Authorization: `Bearer ${options.token}`,
    "X-GitHub-Api-Version": "2022-11-28",
  });

  const encodeGitRef = (ref: string): string =>
    ref.split("/").map(encodeURIComponent).join("/");

  return {
    async findExistingPrByBranch(branch: string): Promise<FactoryDraftPr | null> {
      const head = encodeURIComponent(`${owner}:${branch}`);
      const res = await fetchImpl(`${apiBaseUrl}/repos/${ownerRepo}/pulls?head=${head}&state=all`, {
        method: "GET",
        headers: headers(),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`GitHub findExistingPrByBranch HTTP ${res.status}: ${detail.slice(0, 200)}`);
      }
      const list = (await res.json()) as Array<{
        number: number;
        html_url: string;
        head?: { ref?: string };
      }>;
      const hit = list[0];
      if (!hit) return null;
      return {
        number: hit.number,
        url: hit.html_url,
        branch: hit.head?.ref ?? branch,
        draft: true,
      };
    },

    async prepareDraftBranch(input) {
      const base = input.base ?? "main";
      const filePath = validateRepoFilePath(input.filePath);
      const encodedBranchRef = encodeGitRef(input.branch);
      const encodedBaseRef = encodeGitRef(base);

      // 1. Check whether the deterministic draft branch already exists (crash-safe idempotency)
      let createdBranch = false;
      let commitSha = "";
      const existingRefRes = await fetchImpl(
        `${apiBaseUrl}/repos/${ownerRepo}/git/ref/heads/${encodedBranchRef}`,
        { method: "GET", headers: headers() },
      );

      if (existingRefRes.ok) {
        const refData = (await existingRefRes.json()) as { object?: { sha?: string } };
        commitSha = refData.object?.sha ?? "";
      } else if (existingRefRes.status === 404) {
        const baseRefRes = await fetchImpl(
          `${apiBaseUrl}/repos/${ownerRepo}/git/ref/heads/${encodedBaseRef}`,
          { method: "GET", headers: headers() },
        );
        if (!baseRefRes.ok) {
          const detail = await baseRefRes.text().catch(() => "");
          throw new Error(`GitHub get base ref "${base}" HTTP ${baseRefRes.status}: ${detail.slice(0, 200)}`);
        }
        const baseData = (await baseRefRes.json()) as { object?: { sha?: string } };
        const baseSha = baseData.object?.sha;
        if (!baseSha) {
          throw new Error(`GitHub base ref "${base}" returned no commit SHA`);
        }

        const createRefRes = await fetchImpl(`${apiBaseUrl}/repos/${ownerRepo}/git/refs`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify({
            ref: `refs/heads/${input.branch}`,
            sha: baseSha,
          }),
        });
        if (!createRefRes.ok) {
          const detail = await createRefRes.text().catch(() => "");
          throw new Error(`GitHub create branch "${input.branch}" HTTP ${createRefRes.status}: ${detail.slice(0, 200)}`);
        }
        createdBranch = true;
        commitSha = baseSha;
      } else {
        const detail = await existingRefRes.text().catch(() => "");
        throw new Error(`GitHub get branch ref HTTP ${existingRefRes.status}: ${detail.slice(0, 200)}`);
      }

      // 2. Read target file on the branch and commit updated content if changed
      const encodedFilePath = filePath.split("/").map(encodeURIComponent).join("/");
      const fileRes = await fetchImpl(
        `${apiBaseUrl}/repos/${ownerRepo}/contents/${encodedFilePath}?ref=${encodeURIComponent(input.branch)}`,
        { method: "GET", headers: headers() },
      );
      if (!fileRes.ok) {
        const detail = await fileRes.text().catch(() => "");
        throw new Error(`GitHub get contents "${filePath}" HTTP ${fileRes.status}: ${detail.slice(0, 200)}`);
      }
      const fileData = (await fileRes.json()) as { sha?: string; content?: string; encoding?: string };
      const existingContent = fileData.content
        ? Buffer.from(fileData.content.replaceAll("\n", ""), "base64").toString("utf8")
        : "";
      const nextContent = input.transformContent(existingContent);

      if (nextContent !== existingContent) {
        const putRes = await fetchImpl(
          `${apiBaseUrl}/repos/${ownerRepo}/contents/${encodedFilePath}`,
          {
            method: "PUT",
            headers: headers(),
            body: JSON.stringify({
              message: input.commitMessage,
              content: Buffer.from(nextContent, "utf8").toString("base64"),
              sha: fileData.sha,
              branch: input.branch,
            }),
          },
        );
        if (!putRes.ok) {
          const detail = await putRes.text().catch(() => "");
          throw new Error(`GitHub update contents "${filePath}" HTTP ${putRes.status}: ${detail.slice(0, 200)}`);
        }
        const putData = (await putRes.json()) as { commit?: { sha?: string } };
        commitSha = putData.commit?.sha ?? commitSha;
      }

      return { branch: input.branch, commitSha, filePath, createdBranch };
    },

    async openDraftPr(input): Promise<FactoryDraftPr> {
      const res = await fetchImpl(`${apiBaseUrl}/repos/${ownerRepo}/pulls`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({
          head: input.branch,
          base: input.base ?? "main",
          title: input.title,
          body: input.body,
          draft: true, // Hardcoded draft-only invariant
        }),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`GitHub openDraftPr HTTP ${res.status}: ${detail.slice(0, 200)}`);
      }
      const created = (await res.json()) as { number: number; html_url: string };
      return {
        number: created.number,
        url: created.html_url,
        branch: input.branch,
        draft: true,
      };
    },

    async commentOnIssue(issueNumber: number, body: string) {
      const res = await fetchImpl(`${apiBaseUrl}/repos/${ownerRepo}/issues/${issueNumber}/comments`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ body }),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`GitHub commentOnIssue HTTP ${res.status}: ${detail.slice(0, 200)}`);
      }
      const data = (await res.json()) as { id: number; html_url: string };
      return { id: data.id, htmlUrl: data.html_url };
    },
  };
}

// ─── 3. Linear Connector (GraphQL + Signed Webhook Intake) ───────────────────

export interface LinearConnectorOptions {
  apiKey: string;
  webhookSecret?: string;
  coordinator?: LinearIntakeCoordinator;
  apiUrl?: string;
  fetchImpl?: GatewayFetch;
}

export interface LinearIssueSummary {
  id: string;
  identifier: string;
  title: string;
  description?: string;
  url: string;
  labels: string[];
}

export interface LinearConnector {
  readonly coordinator: LinearIntakeCoordinator;
  getIssue(issueId: string): Promise<LinearIssueSummary | null>;
  postComment(issueId: string, body: string): Promise<{ success: boolean; id?: string }>;
  handleSignedWebhook(input: {
    rawBody: string;
    signatureHeader: string | undefined;
    triggerLabel?: string;
    createRun: (args: {
      dedupeKey: string;
      title: string;
      source: { kind: "linear"; externalId: string; url: string };
    }) => Promise<FactoryIntakeRun> | FactoryIntakeRun;
  }): Promise<{
    accepted: boolean;
    created: boolean;
    duplicate: boolean;
    run?: FactoryIntakeRun;
    reason?: string;
  }>;
}

export function createLinearConnector(options: LinearConnectorOptions): LinearConnector {
  const coordinator = options.coordinator ?? new LinearIntakeCoordinator();
  const apiUrl = options.apiUrl ?? "https://api.linear.app/graphql";
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as GatewayFetch);

  const gql = async <T>(query: string, variables: Record<string, unknown>): Promise<T> => {
    const res = await fetchImpl(apiUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: options.apiKey,
      },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`Linear GraphQL HTTP ${res.status}: ${detail.slice(0, 200)}`);
    }
    const payload = (await res.json()) as { data?: T; errors?: Array<{ message?: string }> };
    if (payload.errors && payload.errors.length > 0) {
      throw new Error(`Linear GraphQL error: ${payload.errors[0]?.message ?? "unknown_error"}`);
    }
    return payload.data as T;
  };

  const postComment = async (issueId: string, body: string) => {
    const data = await gql<{
      commentCreate?: { success?: boolean; comment?: { id?: string } };
    }>(
      `mutation PostComment($issueId: String!, $body: String!) {
        commentCreate(input: { issueId: $issueId, body: $body }) {
          success
          comment { id }
        }
      }`,
      { issueId, body },
    );
    return {
      success: Boolean(data?.commentCreate?.success),
      ...(data?.commentCreate?.comment?.id ? { id: data.commentCreate.comment.id } : {}),
    };
  };

  return {
    coordinator,
    async getIssue(issueId: string): Promise<LinearIssueSummary | null> {
      const data = await gql<{
        issue?: {
          id: string;
          identifier: string;
          title: string;
          description?: string;
          url: string;
          labels?: { nodes?: Array<{ name: string }> };
        } | null;
      }>(
        `query GetIssue($id: String!) {
          issue(id: $id) {
            id
            identifier
            title
            description
            url
            labels { nodes { name } }
          }
        }`,
        { id: issueId },
      );
      const issue = data?.issue;
      if (!issue) return null;
      return {
        id: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        ...(issue.description !== undefined ? { description: issue.description } : {}),
        url: issue.url,
        labels: (issue.labels?.nodes ?? []).map((l) => l.name),
      };
    },

    postComment,

    async handleSignedWebhook(input) {
      if (!options.webhookSecret) {
        return { accepted: false, created: false, duplicate: false, reason: "missing_webhook_secret" };
      }
      if (!verifyHmacSha256Hex(options.webhookSecret, input.rawBody, input.signatureHeader)) {
        return { accepted: false, created: false, duplicate: false, reason: "invalid_signature" };
      }
      const parsed = JSON.parse(input.rawBody) as {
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
        return { accepted: true, created: false, duplicate: false, reason: "ignored_non_issue_event" };
      }
      if (parsed.action === "remove") {
        return { accepted: true, created: false, duplicate: false, reason: "ignored_issue_removed" };
      }

      const issueUuid = parsed.data?.id;
      const event: LinearIssueLabelEvent = {
        issueId: parsed.issueId ?? parsed.data?.identifier ?? parsed.data?.id ?? "",
        issueUrl: parsed.issueUrl ?? parsed.data?.url ?? parsed.url ?? "",
        title: parsed.title ?? parsed.data?.title ?? "",
        labels: Array.isArray(parsed.labels)
          ? parsed.labels
          : (parsed.data?.labels ?? [])
              .map((l) => (typeof l === "string" ? l : (l.name ?? "")))
              .filter(Boolean),
      };

      return coordinator.handleIssueLabelEvent({
        webhookSecret: options.webhookSecret,
        rawBody: input.rawBody,
        signatureHeader: input.signatureHeader,
        event,
        triggerLabel: input.triggerLabel ?? "factory-ready",
        createRun: (args) =>
          input.createRun({
            ...args,
            source: { kind: "linear", externalId: args.source.externalId, url: args.source.url },
          }),
        postLinearComment: async (id, body) => {
          await postComment(issueUuid ?? id, body);
        },
      });
    },
  };
}

// ─── 4. Unified Tool Bundle for Pi CodeMode & Strands AgentHarness ───────────

export function createConnectorTools(connectors: {
  slack?: SlackConnector;
  github?: GitHubConnector;
  linear?: LinearConnector;
}): {
  codemodeTools: PiCodemodeTool[];
  toolSpecs: ToolSpec[];
  harnessTools: Record<string, ToolHandler>;
} {
  const codemodeTools: PiCodemodeTool[] = [];
  const toolSpecs: ToolSpec[] = [];
  const harnessTools: Record<string, ToolHandler> = {};

  const register = (
    name: string,
    description: string,
    parameters: Record<string, unknown>,
    exec: (args: Record<string, unknown>) => Promise<unknown>,
  ) => {
    toolSpecs.push({ name, description, parameters });
    codemodeTools.push({
      name,
      description,
      execute: (raw) => exec((raw ?? {}) as Record<string, unknown>),
    });
    harnessTools[name] = (args) => exec(args);
  };

  if (connectors.slack) {
    const slack = connectors.slack;
    register(
      "slack_post_message",
      "Post a message or thread reply to a Slack channel.",
      {
        type: "object",
        properties: {
          channel: { type: "string" },
          text: { type: "string" },
          threadTs: { type: "string" },
        },
        required: ["channel", "text"],
      },
      (args) =>
        slack.postMessage(
          String(args.channel),
          String(args.text),
          typeof args.threadTs === "string" ? args.threadTs : undefined,
        ),
    );
  }

  if (connectors.github) {
    const github = connectors.github;
    register(
      "github_open_draft_pr",
      "Open a draft-only Pull Request (no merge capability).",
      {
        type: "object",
        properties: {
          branch: { type: "string" },
          base: { type: "string" },
          title: { type: "string" },
          body: { type: "string" },
        },
        required: ["branch", "title", "body"],
      },
      (args) =>
        github.openDraftPr({
          branch: String(args.branch),
          base: typeof args.base === "string" ? args.base : undefined,
          title: String(args.title),
          body: String(args.body),
        }),
    );
  }

  if (connectors.linear) {
    const linear = connectors.linear;
    register(
      "linear_get_issue",
      "Fetch a Linear issue summary by ID or identifier.",
      {
        type: "object",
        properties: { issueId: { type: "string" } },
        required: ["issueId"],
      },
      (args) => linear.getIssue(String(args.issueId)),
    );
    register(
      "linear_post_comment",
      "Post a linkback comment to a Linear issue.",
      {
        type: "object",
        properties: { issueId: { type: "string" }, body: { type: "string" } },
        required: ["issueId", "body"],
      },
      (args) => linear.postComment(String(args.issueId), String(args.body)),
    );
  }

  return { codemodeTools, toolSpecs, harnessTools };
}
