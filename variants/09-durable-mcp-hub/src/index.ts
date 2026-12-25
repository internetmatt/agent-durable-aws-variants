import crypto from "node:crypto";
import http from "node:http";
import zlib from "node:zlib";
import {
  DEFAULT_INLINE_CHECKPOINT_BYTES,
  buildStashMountEntry,
  computeScopeRevision,
  createEd25519AuditSigner,
  evaluateCredentialBinding,
  evaluateDeciderGate,
  evaluateManagedMcpRequest,
  redactSensitivePreview,
  sha256Hex,
  type CheckpointRecord,
  type CheckpointStore,
  type CredentialBindingPolicy,
  type DeciderQuestion,
  type DeciderResult,
  type EvidenceLevel,
  type MaestroFlowReport,
  type ManagedMcpPolicy,
  type MultiplayerRoomCoordinator,
  type PeerNetworkKind,
  type PlaywrightSandboxBundle,
  type SandboxCapabilities,
  type SecretNamespace,
  type SecretProviderPort,
  type SignedAuditEnvelope,
  type StepDefinitionContract,
  type StepRunnerKind,
  type VoiceAuthority,
  type VoiceTurnTakingPreset,
} from "@agent-durable/contracts";
import {
  DurablePipelineController,
  DurableScenarioStore,
  createVoiceControllerMap,
  type PipelineStage,
} from "./scenarios-pipeline.js";
import {
  McpSessionAuthManager,
  matchesPattern,
  type BrowserSessionGrant,
  type McpSessionClaims,
  type PrincipalKind,
} from "./session-auth.js";

export * from "./session-auth.js";
export * from "./scenarios-pipeline.js";

export const MCP_PROTOCOL_VERSION = "2025-06-18" as const;

export interface SkillProvenance {
  readonly repo: string;
  readonly path: string;
  readonly commitSha: string;
  readonly license: string;
}

export interface SkillRegistryEntry {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly sha256: string;
  readonly upstream?: SkillProvenance;
}

/**
 * Local/in-memory CheckpointStore mirroring the 350 KB DynamoDB-to-S3 gzip offload boundary.
 * Swap with boto3/AWS SDK DynamoDB + S3 adapter in production.
 */
export class InMemoryBlobCheckpointStore implements CheckpointStore {
  private readonly records = new Map<string, CheckpointRecord>();
  private readonly blobs = new Map<string, Buffer>();
  private readonly inlineLimitBytes: number;

  constructor(inlineLimitBytes: number = DEFAULT_INLINE_CHECKPOINT_BYTES) {
    this.inlineLimitBytes = inlineLimitBytes;
  }

  private key(tenantId: string, sessionId: string, checkpointId: string): string {
    return `${tenantId}::${sessionId}::${checkpointId}`;
  }

  async put(record: CheckpointRecord, payload: Record<string, unknown>): Promise<CheckpointRecord> {
    const raw = Buffer.from(JSON.stringify(payload), "utf8");
    const k = this.key(record.tenantId, record.sessionId, record.checkpointId);
    if (raw.byteLength > this.inlineLimitBytes) {
      const compressed = zlib.gzipSync(raw);
      const digest = crypto.createHash("sha256").update(raw).digest("hex");
      const uri = `blob://${record.tenantId}/${record.sessionId}/${record.checkpointId}/${digest.slice(0, 16)}.json.gz`;
      this.blobs.set(uri, compressed);
      const stored: CheckpointRecord = {
        ...record,
        inlinePayload: undefined,
        blobOffload: {
          uri,
          encoding: "gzip+json",
          sha256: digest,
          uncompressedBytes: raw.byteLength,
        },
      };
      this.records.set(k, stored);
      return stored;
    }
    const stored: CheckpointRecord = {
      ...record,
      inlinePayload: payload,
      blobOffload: undefined,
    };
    this.records.set(k, stored);
    return stored;
  }

  async get(
    tenantId: string,
    sessionId: string,
    checkpointId?: string,
  ): Promise<{ record: CheckpointRecord; payload: Record<string, unknown> } | null> {
    let record: CheckpointRecord | undefined;
    if (checkpointId) {
      record = this.records.get(this.key(tenantId, sessionId, checkpointId));
    } else {
      const history = await this.listHistory(tenantId, sessionId);
      record = history[history.length - 1];
    }
    if (!record) return null;
    if (record.blobOffload) {
      const compressed = this.blobs.get(record.blobOffload.uri);
      if (!compressed) throw new Error(`Missing offloaded blob: ${record.blobOffload.uri}`);
      const payload = JSON.parse(zlib.gunzipSync(compressed).toString("utf8")) as Record<string, unknown>;
      return { record, payload };
    }
    return { record, payload: record.inlinePayload ?? {} };
  }

  async listHistory(tenantId: string, sessionId: string, limit?: number): Promise<CheckpointRecord[]> {
    const prefix = `${tenantId}::${sessionId}::`;
    const rows = [...this.records.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .map(([, v]) => v)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return limit ? rows.slice(-limit) : rows;
  }
}

export interface PendingHubApproval {
  readonly approvalId: string;
  readonly tenantId: string;
  readonly sessionId: string;
  readonly requestedByDeviceId: string;
  readonly action: string;
  readonly prompt: string;
  readonly scopeRevision: string;
  readonly status: "pending";
  readonly createdAt: string;
}

export interface DurableMcpHubDeps {
  readonly auth: McpSessionAuthManager;
  readonly auditSigningSeed: string;
  readonly mcpPolicy: ManagedMcpPolicy;
  readonly skills: readonly SkillRegistryEntry[];
  readonly checkpointStore?: CheckpointStore;
  readonly initialFiles?: Readonly<Record<string, string>>;
  readonly nowEpochSeconds?: () => number;
  readonly decider?: (input: {
    question: DeciderQuestion;
    text: string;
  }) => Promise<DeciderResult> | DeciderResult;
  readonly secretProvider?: SecretProviderPort;
  readonly roomCoordinator?: MultiplayerRoomCoordinator;
  readonly credentialBinding?: CredentialBindingPolicy;
  readonly sandboxCapabilities?: SandboxCapabilities;
  readonly egressFetch?: (
    url: string,
    init: { method: string; headers: Record<string, string> },
  ) => Promise<{ status: number; text: () => Promise<string> }>;
}

export interface JsonRpcRequest {
  readonly jsonrpc?: "2.0";
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

const ALL_TOOLS = [
  { name: "skills.list", description: "List registered skills and provenance metadata." },
  { name: "skills.read", description: "Read a skill's SKILL.md content by ID." },
  { name: "files.list", description: "List tenant workspace files as progressive-disclosure Stash entries." },
  { name: "files.read_range", description: "Read a line slice of a tenant workspace file." },
  { name: "files.write_artifact", description: "Write a tenant-scoped artifact file." },
  { name: "state.load_checkpoint", description: "Load latest or specific durable checkpoint for a session." },
  { name: "state.save_checkpoint", description: "Save a durable checkpoint (auto-offloads gzip >350 KB)." },
  { name: "decider.classify", description: "Run a System-1 Decider confidence gate." },
  { name: "approval.request", description: "Park a durable exact-action approval request for a human operator." },
  { name: "audit.list_signed", description: "Return Ed25519-signed runtime audit envelopes." },
  { name: "scenarios.discover", description: "Discover Gherkin scenarios and assign deterministic durable IDs." },
  { name: "scenarios.groom", description: "Groom a discovered scenario with runners, risk tier, owner, and evidence level." },
  { name: "scenarios.execute", description: "Normalize Playwright and Maestro execution evidence into StepExecutionReceipts." },
  { name: "pipeline.run", description: "Advance a durable build/test/deploy/runtime_verify pipeline with HITL approval gates." },
  { name: "voice.control", description: "Control session walkie-talkie PTT, 2-stage barge-in, interrupt, and turn-taking presets." },
  { name: "rooms.claim_task", description: "Atomically claim a multiplayer room task lease over Tailscale or VPN." },
  { name: "rooms.release_task", description: "Release a multiplayer room task lease." },
  { name: "rooms.approve_proposal", description: "Approve or reject a room proposal with independent verifier enforcement." },
  { name: "secrets.list_keys", description: "List secret key names only (never values) from Vault KV v2 or 1Password." },
  { name: "secrets.proxy_request", description: "Execute an outbound request with server-side secret injection (raw value never returned)." },
] as const;

function parseFileUri(uri: string): { tenantId: string; workspace: string; relativePath: string } | null {
  if (!uri.startsWith("files://")) return null;
  const rest = uri.slice("files://".length);
  const parts = rest.split("/");
  if (parts.length < 3) return null;
  const [tenantId, workspace, ...pathParts] = parts as [string, string, ...string[]];
  const relativePath = pathParts.join("/");
  if (!tenantId || !workspace || !relativePath || relativePath.includes("..")) return null;
  return { tenantId, workspace, relativePath };
}

function parseStateUri(uri: string): { tenantId: string; sessionId: string } | null {
  const m = uri.match(/^state:\/\/([^/]+)\/([^/]+)\/latest$/);
  if (!m) return null;
  return { tenantId: m[1]!, sessionId: m[2]! };
}

function isResourceAllowed(uri: string, claims: McpSessionClaims): boolean {
  return claims.allowedResourcePrefixes.some((prefix) => uri.startsWith(prefix));
}

function isToolAllowedForToken(toolName: string, claims: McpSessionClaims): boolean {
  return claims.allowedTools.some((pattern) => matchesPattern(toolName, pattern));
}

export function createDurableMcpHub(deps: DurableMcpHubDeps) {
  const checkpointStore = deps.checkpointStore ?? new InMemoryBlobCheckpointStore();
  const auditSigner = createEd25519AuditSigner(deps.auditSigningSeed);
  const skillsById = new Map<string, SkillRegistryEntry>(deps.skills.map((s) => [s.id, s]));
  const files = new Map<string, string>(Object.entries(deps.initialFiles ?? {}));
  const auditLog: SignedAuditEnvelope[] = [];
  const pendingApprovals = new Map<string, PendingHubApproval>();
  const nowSec = deps.nowEpochSeconds ?? (() => Math.floor(Date.now() / 1000));
  const nowIso = () => new Date(nowSec() * 1000).toISOString();
  const scenarioStore = new DurableScenarioStore(nowIso);
  const pipelineController = new DurablePipelineController(nowIso);
  const voiceControllers = createVoiceControllerMap();

  function recordAudit(claims: McpSessionClaims | null, endpoint: string, body: unknown): SignedAuditEnvelope {
    const envelope = auditSigner.sign({
      revisionId: claims?.ceilingVersion ?? "unauthenticated",
      source: claims ? `${claims.principalKind}:${claims.deviceId}` : "anonymous",
      endpoint,
      body: JSON.stringify(body),
    });
    auditLog.push(envelope);
    return envelope;
  }

  function rpcError(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcResponse {
    return { jsonrpc: "2.0", id, error: { code, message, data } };
  }

  async function handleRpc(
    request: JsonRpcRequest,
    bearerToken: string | undefined,
    observedPeerId?: string,
  ): Promise<JsonRpcResponse> {
    const id = request.id ?? null;

    if (request.method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          serverInfo: { name: "durable-mcp-hub", version: "0.1.0" },
          capabilities: {
            resources: { listChanged: false },
            tools: { listChanged: false },
          },
          auditVerifier: auditSigner.verifier,
        },
      };
    }

    const authResult = deps.auth.verifySessionToken(bearerToken, nowSec(), observedPeerId);
    if (!authResult.ok) {
      recordAudit(null, request.method, { denied: authResult.reason });
      return rpcError(id, -32001, `Unauthorized: ${authResult.reason}`);
    }
    const claims = authResult.claims;
    const params = request.params ?? {};

    if (request.method === "resources/list") {
      const resources: Array<{ uri: string; name: string; mimeType: string; meta?: unknown }> = [];
      if (isResourceAllowed("skills://index", claims)) {
        resources.push({ uri: "skills://index", name: "Skills Index", mimeType: "application/json" });
      }
      if (isResourceAllowed("scenarios://index", claims)) {
        resources.push({ uri: "scenarios://index", name: "Durable Scenarios Index", mimeType: "application/json" });
      }
      for (const skill of deps.skills) {
        const uri = `skills://${skill.id}/SKILL.md`;
        if (isResourceAllowed(uri, claims)) {
          resources.push({
            uri,
            name: skill.name,
            mimeType: "text/markdown",
            meta: { sha256: skill.sha256, upstream: skill.upstream },
          });
        }
      }
      for (const [uri, content] of files.entries()) {
        if (uri.startsWith(`files://${claims.tenantId}/`) && isResourceAllowed(uri, claims)) {
          const stash = buildStashMountEntry({ relativePath: uri, content });
          resources.push({ uri, name: uri, mimeType: "text/plain", meta: stash });
        }
      }
      return { jsonrpc: "2.0", id, result: { resources } };
    }

    if (request.method === "resources/read") {
      const uri = String(params.uri ?? "");
      if (!isResourceAllowed(uri, claims)) {
        recordAudit(claims, `resources/read:${uri}`, { denied: "resource_scope_denied" });
        return rpcError(id, -32003, "Forbidden: resource outside session token scope");
      }

      if (uri === "scenarios://index") {
        const list = scenarioStore.list();
        recordAudit(claims, "resources/read:scenarios://index", { count: list.length });
        return {
          jsonrpc: "2.0",
          id,
          result: { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(list) }] },
        };
      }

      if (uri === "skills://index") {
        const index = deps.skills.map((s) => ({
          id: s.id,
          name: s.name,
          description: s.description,
          sha256: s.sha256,
          upstream: s.upstream,
        }));
        recordAudit(claims, "resources/read:skills://index", { count: index.length });
        return {
          jsonrpc: "2.0",
          id,
          result: { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(index) }] },
        };
      }

      const skillMatch = uri.match(/^skills:\/\/([^/]+)\/SKILL\.md$/);
      if (skillMatch) {
        const skill = skillsById.get(skillMatch[1]!);
        if (!skill) return rpcError(id, -32004, `Skill not found: ${skillMatch[1]}`);
        recordAudit(claims, `resources/read:${uri}`, { sha256: skill.sha256 });
        return {
          jsonrpc: "2.0",
          id,
          result: { contents: [{ uri, mimeType: "text/markdown", text: skill.content }] },
        };
      }

      const fileParts = parseFileUri(uri);
      if (fileParts) {
        if (fileParts.tenantId !== claims.tenantId) {
          recordAudit(claims, `resources/read:${uri}`, { denied: "cross_tenant_denied" });
          return rpcError(id, -32003, "Forbidden: cross-tenant file access denied");
        }
        const content = files.get(uri);
        if (content === undefined) return rpcError(id, -32004, `File not found: ${uri}`);
        const stash = buildStashMountEntry({ relativePath: fileParts.relativePath, content });
        recordAudit(claims, `resources/read:${uri}`, { sha256: stash.sha256, truncated: stash.truncated });
        return {
          jsonrpc: "2.0",
          id,
          result: { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(stash) }] },
        };
      }

      const stateParts = parseStateUri(uri);
      if (stateParts) {
        if (stateParts.tenantId !== claims.tenantId) {
          recordAudit(claims, `resources/read:${uri}`, { denied: "cross_tenant_denied" });
          return rpcError(id, -32003, "Forbidden: cross-tenant state access denied");
        }
        const latest = await checkpointStore.get(stateParts.tenantId, stateParts.sessionId);
        recordAudit(claims, `resources/read:${uri}`, { found: Boolean(latest) });
        return {
          jsonrpc: "2.0",
          id,
          result: { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(latest) }] },
        };
      }

      return rpcError(id, -32004, `Unsupported resource URI: ${uri}`);
    }

    if (request.method === "tools/list") {
      const visible = ALL_TOOLS.filter((tool) => isToolAllowedForToken(tool.name, claims));
      return { jsonrpc: "2.0", id, result: { tools: visible } };
    }

    if (request.method === "tools/call") {
      const toolName = String(params.name ?? "");
      const args = (params.arguments ?? {}) as Record<string, unknown>;

      if (!isToolAllowedForToken(toolName, claims)) {
        recordAudit(claims, `tools/call:${toolName}`, { denied: "token_tool_scope_denied" });
        return rpcError(id, -32003, `Forbidden: tool "${toolName}" not in session token scope`);
      }

      const mcpCheck = evaluateManagedMcpRequest({
        policy: deps.mcpPolicy,
        request: {
          mcpVersion: MCP_PROTOCOL_VERSION,
          method: "tools/call",
          toolName,
          sourceId: typeof args.sourceId === "string" ? args.sourceId : undefined,
        },
      });
      if (!mcpCheck.allowed) {
        recordAudit(claims, `tools/call:${toolName}`, { denied: mcpCheck.reason });
        return rpcError(id, -32003, `Forbidden by managed MCP policy: ${mcpCheck.reason}`);
      }

      if (toolName === "skills.list") {
        const result = deps.skills.map((s) => ({
          id: s.id,
          name: s.name,
          description: s.description,
          sha256: s.sha256,
          upstream: s.upstream,
        }));
        recordAudit(claims, "tools/call:skills.list", { count: result.length });
        return { jsonrpc: "2.0", id, result };
      }

      if (toolName === "skills.read") {
        const skillId = String(args.id ?? "");
        const skill = skillsById.get(skillId);
        if (!skill) return rpcError(id, -32004, `Skill not found: ${skillId}`);
        recordAudit(claims, "tools/call:skills.read", { skillId, sha256: skill.sha256 });
        return { jsonrpc: "2.0", id, result: skill };
      }

      if (toolName === "files.list") {
        const workspace = String(args.workspace ?? "default");
        const prefix = `files://${claims.tenantId}/${workspace}/`;
        const entries = [...files.entries()]
          .filter(([uri]) => uri.startsWith(prefix) && isResourceAllowed(uri, claims))
          .map(([uri, content]) =>
            buildStashMountEntry({ relativePath: uri.slice(prefix.length), content }),
          );
        recordAudit(claims, "tools/call:files.list", { workspace, count: entries.length });
        return { jsonrpc: "2.0", id, result: { entries } };
      }

      if (toolName === "files.read_range") {
        const uri = String(args.uri ?? "");
        const parsed = parseFileUri(uri);
        if (!parsed || parsed.tenantId !== claims.tenantId || !isResourceAllowed(uri, claims)) {
          recordAudit(claims, "tools/call:files.read_range", { uri, denied: "forbidden" });
          return rpcError(id, -32003, "Forbidden: file outside tenant or token scope");
        }
        const content = files.get(uri);
        if (content === undefined) return rpcError(id, -32004, `File not found: ${uri}`);
        const lines = content.split(/\r?\n/);
        const startLine = Math.max(1, Number(args.startLine ?? 1));
        const endLine = Math.min(lines.length, Number(args.endLine ?? lines.length));
        const slice = lines.slice(startLine - 1, endLine).join("\n");
        recordAudit(claims, "tools/call:files.read_range", { uri, startLine, endLine });
        return {
          jsonrpc: "2.0",
          id,
          result: { uri, startLine, endLine, totalLines: lines.length, content: slice },
        };
      }

      if (toolName === "files.write_artifact") {
        const uri = String(args.uri ?? "");
        const content = String(args.content ?? "");
        const parsed = parseFileUri(uri);
        if (!parsed || parsed.tenantId !== claims.tenantId || !isResourceAllowed(uri, claims)) {
          recordAudit(claims, "tools/call:files.write_artifact", { uri, denied: "forbidden" });
          return rpcError(id, -32003, "Forbidden: cannot write outside tenant or token scope");
        }
        files.set(uri, content);
        const digest = sha256Hex(content);
        recordAudit(claims, "tools/call:files.write_artifact", { uri, sha256: digest });
        return { jsonrpc: "2.0", id, result: { uri, sha256: digest, bytes: Buffer.byteLength(content, "utf8") } };
      }

      if (toolName === "state.save_checkpoint") {
        const sessionId = String(args.sessionId ?? "");
        const checkpointId = String(args.checkpointId ?? "");
        const payload = (args.payload ?? {}) as Record<string, unknown>;
        if (!sessionId || !checkpointId) {
          return rpcError(id, -32602, "state.save_checkpoint requires sessionId and checkpointId");
        }
        const saved = await checkpointStore.put(
          {
            tenantId: claims.tenantId,
            sessionId,
            checkpointId,
            parentCheckpointId: typeof args.parentCheckpointId === "string" ? args.parentCheckpointId : undefined,
            createdAt: new Date(nowSec() * 1000).toISOString(),
          },
          payload,
        );
        recordAudit(claims, "tools/call:state.save_checkpoint", {
          sessionId,
          checkpointId,
          offloaded: Boolean(saved.blobOffload),
        });
        return { jsonrpc: "2.0", id, result: saved };
      }

      if (toolName === "state.load_checkpoint") {
        const sessionId = String(args.sessionId ?? "");
        const checkpointId = typeof args.checkpointId === "string" ? args.checkpointId : undefined;
        const loaded = await checkpointStore.get(claims.tenantId, sessionId, checkpointId);
        recordAudit(claims, "tools/call:state.load_checkpoint", {
          sessionId,
          checkpointId: checkpointId ?? "latest",
          found: Boolean(loaded),
        });
        return { jsonrpc: "2.0", id, result: loaded };
      }

      if (toolName === "decider.classify") {
        const text = String(args.text ?? "");
        const question = (args.question ?? { mode: "noul", minConfidence: 0.85 }) as DeciderQuestion;
        const highRiskAction = Boolean(args.highRiskAction);
        if (!deps.decider) {
          return rpcError(id, -32004, "Decider adapter not configured");
        }
        const deciderResult = await deps.decider({ question, text });
        const gate = evaluateDeciderGate({
          result: deciderResult,
          minConfidence: question.minConfidence,
          highRiskAction,
        });
        recordAudit(claims, "tools/call:decider.classify", {
          mode: deciderResult.mode,
          confidence: deciderResult.confidence,
          decision: gate.decision,
        });
        return { jsonrpc: "2.0", id, result: { deciderResult, gate } };
      }

      if (toolName === "approval.request") {
        const sessionId = String(args.sessionId ?? "");
        const action = String(args.action ?? "");
        const prompt = String(args.prompt ?? "");
        const packet = (args.packet ?? {}) as Record<string, unknown>;
        const scopeRevision = computeScopeRevision(action, packet);
        const approval: PendingHubApproval = {
          approvalId: crypto.randomUUID(),
          tenantId: claims.tenantId,
          sessionId,
          requestedByDeviceId: claims.deviceId,
          action,
          prompt,
          scopeRevision,
          status: "pending",
          createdAt: new Date(nowSec() * 1000).toISOString(),
        };
        pendingApprovals.set(approval.approvalId, approval);
        recordAudit(claims, "tools/call:approval.request", {
          approvalId: approval.approvalId,
          action,
          scopeRevision,
        });
        return { jsonrpc: "2.0", id, result: approval };
      }

      if (toolName === "audit.list_signed") {
        return { jsonrpc: "2.0", id, result: { verifier: auditSigner.verifier, envelopes: [...auditLog] } };
      }

      if (toolName === "scenarios.discover") {
        const featureText = String(args.featureText ?? "");
        const registry = Array.isArray(args.registry) ? (args.registry as StepDefinitionContract[]) : undefined;
        const discovered = scenarioStore.discover({ featureText, registry });
        recordAudit(claims, "tools/call:scenarios.discover", {
          count: discovered.length,
          ids: discovered.map((d) => d.durableScenarioId),
        });
        return { jsonrpc: "2.0", id, result: { scenarios: discovered } };
      }

      if (toolName === "scenarios.groom") {
        const updated = scenarioStore.groom({
          durableScenarioId: String(args.durableScenarioId ?? ""),
          runners: Array.isArray(args.runners) ? (args.runners as StepRunnerKind[]) : undefined,
          riskTier: args.riskTier as "low" | "medium" | "high" | undefined,
          acceptanceNotes: typeof args.acceptanceNotes === "string" ? args.acceptanceNotes : undefined,
          evidenceLevel: args.evidenceLevel as EvidenceLevel | undefined,
          owner: typeof args.owner === "string" ? args.owner : undefined,
        });
        recordAudit(claims, "tools/call:scenarios.groom", {
          durableScenarioId: updated.durableScenarioId,
          groomRevision: updated.groomRevision,
        });
        return { jsonrpc: "2.0", id, result: updated };
      }

      if (toolName === "scenarios.execute") {
        const outcome = scenarioStore.execute({
          durableScenarioId: String(args.durableScenarioId ?? ""),
          runId: typeof args.runId === "string" ? args.runId : undefined,
          revisionSha: typeof args.revisionSha === "string" ? args.revisionSha : undefined,
          playwrightBundle: args.playwrightBundle as PlaywrightSandboxBundle | undefined,
          maestroReport: args.maestroReport as MaestroFlowReport | undefined,
        });
        recordAudit(claims, "tools/call:scenarios.execute", {
          durableScenarioId: outcome.durableScenarioId,
          runId: outcome.runId,
          receiptCount: outcome.receipts.length,
        });
        return { jsonrpc: "2.0", id, result: outcome };
      }

      if (toolName === "pipeline.run") {
        const runId = String(args.runId ?? "");
        const targetRef = String(args.targetRef ?? "main");
        const stage = String(args.stage ?? "build") as PipelineStage;
        const authority = (args.authority as VoiceAuthority | undefined) ?? "explicit_approved";
        const approval = args.approval as { approvalId: string; scopeRevision: string } | undefined;
        try {
          const outcome = pipelineController.runStage({
            runId,
            targetRef,
            stage,
            authority,
            approval,
            parkApproval: (packet) => {
              const approvalId = crypto.randomUUID();
              pendingApprovals.set(approvalId, {
                approvalId,
                tenantId: claims.tenantId,
                sessionId: packet.sessionId,
                requestedByDeviceId: claims.deviceId,
                action: packet.action,
                prompt: packet.prompt,
                scopeRevision: packet.scopeRevision,
                status: "pending",
                createdAt: nowIso(),
              });
              return { approvalId, scopeRevision: packet.scopeRevision };
            },
          });
          recordAudit(claims, "tools/call:pipeline.run", {
            runId,
            stage,
            status: outcome.status,
            replayed: outcome.replayed,
          });
          return { jsonrpc: "2.0", id, result: outcome };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          recordAudit(claims, "tools/call:pipeline.run", { runId, stage, denied: message });
          return rpcError(id, -32003, `Forbidden: ${message}`);
        }
      }

      if (toolName === "voice.control") {
        const sessionKey = `${claims.tenantId}::${String(args.sessionId ?? claims.deviceId)}`;
        const action = String(args.action ?? "status");
        const { controller, events } = voiceControllers.getOrCreate(sessionKey);
        const eventsBefore = events.length;
        let payload: unknown;
        switch (action) {
          case "ptt_down":
            payload = { state: controller.pttDown() };
            break;
          case "ptt_up":
            payload = { state: controller.pttUp() };
            break;
          case "assistant_start":
            payload = { state: controller.assistantAudioStart(String(args.responseId ?? "resp-local")) };
            break;
          case "transcript":
            payload = controller.onUserTranscript(String(args.text ?? ""), args.isFinal !== false);
            break;
          case "interrupt":
            payload = controller.interrupt();
            break;
          case "set_preset":
            payload = { config: controller.setPreset(String(args.preset ?? "conversational") as VoiceTurnTakingPreset) };
            break;
          default:
            payload = controller.snapshot();
            break;
        }
        const emittedEvents = events.slice(eventsBefore);
        recordAudit(claims, "tools/call:voice.control", { action, emittedEvents });
        return {
          jsonrpc: "2.0",
          id,
          result: { action, outcome: payload, emittedEvents, snapshot: controller.snapshot() },
        };
      }

      if (toolName === "rooms.claim_task") {
        if (!deps.roomCoordinator) {
          return rpcError(id, -32004, "Room coordinator not configured");
        }
        const peer = {
          network: (claims.peerNetwork ?? "loopback") as PeerNetworkKind,
          peerId: claims.peerId ?? observedPeerId ?? claims.deviceId,
          userId: String(args.userId ?? claims.approvedByUserId),
          deviceId: claims.deviceId,
        };
        const res = deps.roomCoordinator.claimTask({
          roomId: String(args.roomId ?? ""),
          taskId: String(args.taskId ?? ""),
          peer,
          leaseSeconds: Number(args.leaseSeconds ?? 300),
          nowEpochSeconds: nowSec(),
        });
        recordAudit(claims, "tools/call:rooms.claim_task", {
          roomId: args.roomId,
          taskId: args.taskId,
          claimed: res.claimed,
        });
        return { jsonrpc: "2.0", id, result: res };
      }

      if (toolName === "rooms.release_task") {
        if (!deps.roomCoordinator) {
          return rpcError(id, -32004, "Room coordinator not configured");
        }
        const peer = {
          network: (claims.peerNetwork ?? "loopback") as PeerNetworkKind,
          peerId: claims.peerId ?? observedPeerId ?? claims.deviceId,
          userId: String(args.userId ?? claims.approvedByUserId),
          deviceId: claims.deviceId,
        };
        const res = deps.roomCoordinator.releaseTask({
          roomId: String(args.roomId ?? ""),
          taskId: String(args.taskId ?? ""),
          peer,
        });
        recordAudit(claims, "tools/call:rooms.release_task", {
          roomId: args.roomId,
          taskId: args.taskId,
          released: res.released,
        });
        return { jsonrpc: "2.0", id, result: res };
      }

      if (toolName === "rooms.approve_proposal") {
        if (!deps.roomCoordinator) {
          return rpcError(id, -32004, "Room coordinator not configured");
        }
        const peer = {
          network: (claims.peerNetwork ?? "loopback") as PeerNetworkKind,
          peerId: claims.peerId ?? observedPeerId ?? claims.deviceId,
          userId: String(args.userId ?? claims.approvedByUserId),
          deviceId: claims.deviceId,
        };
        const res = deps.roomCoordinator.approveProposal({
          roomId: String(args.roomId ?? ""),
          proposalId: String(args.proposalId ?? ""),
          verifierPeer: peer,
          scopeRevision: String(args.scopeRevision ?? ""),
          decision: (args.decision === "rejected" ? "rejected" : "approved"),
        });
        recordAudit(claims, "tools/call:rooms.approve_proposal", {
          roomId: args.roomId,
          proposalId: args.proposalId,
          accepted: res.accepted,
        });
        return { jsonrpc: "2.0", id, result: res };
      }

      if (toolName === "secrets.list_keys") {
        if (!deps.secretProvider) {
          return rpcError(id, -32004, "Secret provider not configured");
        }
        const namespace = (args.namespace === "identities" ? "identities" : "app") as SecretNamespace;
        try {
          const keys = await deps.secretProvider.listKeys(namespace);
          recordAudit(claims, "tools/call:secrets.list_keys", {
            provider: deps.secretProvider.kind,
            namespace,
            keyCount: keys.length,
          });
          return { jsonrpc: "2.0", id, result: { provider: deps.secretProvider.kind, namespace, keys } };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          recordAudit(claims, "tools/call:secrets.list_keys", { namespace, denied: message });
          return rpcError(id, -32003, `Forbidden: ${message}`);
        }
      }

      if (toolName === "secrets.proxy_request") {
        if (!deps.secretProvider || !deps.credentialBinding || !deps.egressFetch) {
          return rpcError(id, -32004, "Secret proxy not fully configured");
        }
        const namespace = (args.namespace === "identities" ? "identities" : "app") as SecretNamespace;
        const secretKey = String(args.secretKey ?? "");
        const targetUrl = new URL(String(args.url ?? ""));
        const method = String(args.method ?? "GET").toUpperCase() as
          | "GET"
          | "HEAD"
          | "POST"
          | "PUT"
          | "PATCH"
          | "DELETE";
        const port = targetUrl.port ? Number(targetUrl.port) : targetUrl.protocol === "https:" ? 443 : 80;
        const policyDecision = evaluateCredentialBinding({
          sandboxCapabilities: deps.sandboxCapabilities ?? { supportsPerBinaryRules: true },
          binding: deps.credentialBinding,
          request: {
            host: targetUrl.hostname,
            port,
            path: targetUrl.pathname,
            method,
          },
        });
        if (!policyDecision.allowed) {
          recordAudit(claims, "tools/call:secrets.proxy_request", {
            secretKey,
            host: targetUrl.hostname,
            denied: policyDecision.reason,
          });
          return rpcError(id, -32003, `Forbidden by credential binding: ${policyDecision.reason}`);
        }

        const headers: Record<string, string> = {};
        if (policyDecision.injectCredential) {
          try {
            const resolved = await deps.secretProvider.resolveScoped({
              namespace,
              only: [secretKey],
            });
            const value = resolved[secretKey];
            if (!value) {
              return rpcError(id, -32004, `Secret key not found: ${secretKey}`);
            }
            headers[policyDecision.headerName] = `Bearer ${value}`;
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            recordAudit(claims, "tools/call:secrets.proxy_request", { secretKey, denied: message });
            return rpcError(id, -32003, `Forbidden: ${message}`);
          }
        }

        const upstream = await deps.egressFetch(targetUrl.toString(), { method, headers });
        const rawBody = await upstream.text();
        // Scrub both well-known secret patterns and the exact injected secret value if echoed upstream.
        let safeBody = redactSensitivePreview(rawBody);
        if (policyDecision.injectCredential && headers[policyDecision.headerName]) {
          const rawVal = headers[policyDecision.headerName]!.replace(/^Bearer\s+/, "");
          if (rawVal) safeBody = safeBody.split(rawVal).join("[REDACTED]");
        }
        recordAudit(claims, "tools/call:secrets.proxy_request", {
          provider: deps.secretProvider.kind,
          secretKey,
          host: targetUrl.hostname,
          status: upstream.status,
          injected: policyDecision.injectCredential,
        });
        return {
          jsonrpc: "2.0",
          id,
          result: {
            status: upstream.status,
            injected: policyDecision.injectCredential,
            bodyPreview: safeBody.slice(0, 512),
          },
        };
      }

      return rpcError(id, -32601, `Unknown tool: ${toolName}`);
    }

    return rpcError(id, -32601, `Method not found: ${request.method}`);
  }

  return {
    auth: deps.auth,
    auditVerifier: auditSigner.verifier,
    handleRpc,
    listPendingApprovals: () => [...pendingApprovals.values()],
    listAuditEnvelopes: () => [...auditLog],
  };
}

export type DurableMcpHub = ReturnType<typeof createDurableMcpHub>;

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function extractBearer(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const m = header.match(/^Bearer\s+(.+)$/i);
  return m ? m[1]!.trim() : undefined;
}

/** Streamable HTTP server serving MCP 2.0 JSON-RPC + OAuth device-code endpoints. */
export function createNodeHttpServer(
  hub: DurableMcpHub,
  options?: {
    ceilingTools?: readonly string[];
    ceilingResourcePrefixes?: readonly string[];
    ceilingVersion?: string;
    nowEpochSeconds?: () => number;
    resolveBrowserSession?: (req: http.IncomingMessage, body: Record<string, unknown>) => BrowserSessionGrant | null;
  },
): http.Server {
  const nowSec = options?.nowEpochSeconds ?? (() => Math.floor(Date.now() / 1000));
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, { ok: true, protocolVersion: MCP_PROTOCOL_VERSION });
        return;
      }
      if (req.method === "POST" && url.pathname === "/oauth/device/code") {
        const body = await readJsonBody(req);
        const started = hub.auth.startDeviceAuthorization({
          principalKind: String(body.principalKind ?? "device") as PrincipalKind,
          principalId: String(body.principalId ?? ""),
          deviceId: String(body.deviceId ?? ""),
          peerNetwork: typeof body.peerNetwork === "string" ? (body.peerNetwork as PeerNetworkKind) : undefined,
          peerId: typeof body.peerId === "string" ? body.peerId : undefined,
          requestedTools: Array.isArray(body.requestedTools) ? (body.requestedTools as string[]) : [],
          requestedResourcePrefixes: Array.isArray(body.requestedResourcePrefixes)
            ? (body.requestedResourcePrefixes as string[])
            : [],
          nowEpochSeconds: nowSec(),
        });
        sendJson(res, 200, started);
        return;
      }
      if (req.method === "POST" && url.pathname === "/oauth/device/approve") {
        const body = await readJsonBody(req);
        const browserSession = options?.resolveBrowserSession?.(req, body) ?? null;
        if (!browserSession) {
          sendJson(res, 401, { error: "browser_session_required" });
          return;
        }
        const minted = hub.auth.approveDeviceInBrowserSession({
          userCode: String(body.userCode ?? ""),
          browserSession,
          grantedTools: Array.isArray(body.grantedTools) ? (body.grantedTools as string[]) : undefined,
          grantedResourcePrefixes: Array.isArray(body.grantedResourcePrefixes)
            ? (body.grantedResourcePrefixes as string[])
            : undefined,
          ceilingTools: options?.ceilingTools ?? [],
          ceilingResourcePrefixes: options?.ceilingResourcePrefixes ?? [],
          ceilingVersion: options?.ceilingVersion ?? "v1",
          ttlSeconds: Number(body.ttlSeconds ?? 3600),
          nowEpochSeconds: nowSec(),
        });
        sendJson(res, 200, minted);
        return;
      }
      if (req.method === "POST" && url.pathname === "/oauth/device/revoke") {
        const body = await readJsonBody(req);
        if (typeof body.deviceId === "string") hub.auth.revokeDevice(body.deviceId);
        if (typeof body.tokenId === "string") hub.auth.revokeToken(body.tokenId);
        sendJson(res, 200, { revoked: true });
        return;
      }
      if (req.method === "POST" && url.pathname === "/mcp") {
        const body = (await readJsonBody(req)) as unknown as JsonRpcRequest;
        const peerHeader = req.headers["x-peer-identity"];
        const observedPeerId = typeof peerHeader === "string" ? peerHeader : undefined;
        const rpcRes = await hub.handleRpc(body, extractBearer(req.headers.authorization), observedPeerId);
        sendJson(res, 200, rpcRes);
        return;
      }
      sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
}

export interface LambdaHttpEventV2 {
  readonly rawPath: string;
  readonly requestContext: { readonly http: { readonly method: string } };
  readonly headers?: Readonly<Record<string, string | undefined>>;
  readonly body?: string;
}

/** AWS Lambda Function URL / API Gateway HTTP API v2 adapter ($0/mo idle). */
export function createLambdaMcpHandler(hub: DurableMcpHub) {
  return async (event: LambdaHttpEventV2) => {
    if (event.requestContext.http.method === "GET" && event.rawPath === "/health") {
      return {
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ok: true, protocolVersion: MCP_PROTOCOL_VERSION }),
      };
    }
    if (event.requestContext.http.method === "POST" && event.rawPath === "/mcp") {
      const rpcReq = JSON.parse(event.body ?? "{}") as JsonRpcRequest;
      const authHeader = event.headers?.authorization ?? event.headers?.Authorization;
      const observedPeerId = event.headers?.["x-peer-identity"] ?? event.headers?.["X-Peer-Identity"];
      const rpcRes = await hub.handleRpc(rpcReq, extractBearer(authHeader), observedPeerId);
      return {
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(rpcRes),
      };
    }
    return {
      statusCode: 404,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ error: "not_found" }),
    };
  };
}
