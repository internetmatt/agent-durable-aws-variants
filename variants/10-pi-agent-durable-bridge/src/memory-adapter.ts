import crypto from "node:crypto";
import {
  validateSafeEndpointUrl,
  type HarnessHook,
  type HarnessTurnContext,
} from "@agent-durable/contracts";
import type { ToolHandler, ToolSpec } from "@agent-durable/variant-01-strands-harness";
import type { GatewayFetch } from "./gateway-adapters.js";
import type { PiCodemodeTool } from "./pi-codemode-adapter.js";
import type { PiDurableStorageLike } from "./pi-durable-adapter.js";

/**
 * Portable memory entry shared across local Pi Durable storage, Projecto unified memory,
 * and AWS Bedrock AgentCore Memory.
 */
export interface AgentMemoryEntry {
  id: string;
  tenantId: string;
  sessionId?: string;
  namespace: string;
  text: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export interface RememberInput {
  tenantId: string;
  sessionId?: string;
  namespace?: string;
  text: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

export interface RecallInput {
  tenantId: string;
  sessionId?: string;
  namespace?: string;
  query: string;
  limit?: number;
}

export interface AgentMemoryPort {
  remember(input: RememberInput): Promise<AgentMemoryEntry>;
  recall(input: RecallInput): Promise<AgentMemoryEntry[]>;
  forget(id: string, tenantId: string): Promise<boolean>;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((tok) => tok.length >= 2);
}

function tokenOverlapScore(query: string, candidate: string): number {
  const qTokens = new Set(tokenize(query));
  if (qTokens.size === 0) return 1;
  const cTokens = new Set(tokenize(candidate));
  let hits = 0;
  for (const tok of qTokens) {
    if (cTokens.has(tok)) hits += 1;
  }
  return hits / qTokens.size;
}

/**
 * Durable local memory store backed by `PiDurableStorageLike`.
 * Commits `remember` / `forget` tombstones write-ahead and scopes `recall` strictly by `tenantId`
 * (plus optional `namespace` and `sessionId`).
 */
export class PiDurableMemoryStore implements AgentMemoryPort {
  constructor(
    private readonly storage: PiDurableStorageLike,
    private readonly nowIso: () => string = () => new Date().toISOString(),
  ) {}

  private logKey(tenantId: string): string {
    return `${tenantId}:memory`;
  }

  private async materialize(tenantId: string): Promise<AgentMemoryEntry[]> {
    const entries = await this.storage.list(this.logKey(tenantId));
    const live = new Map<string, AgentMemoryEntry>();
    for (const entry of entries) {
      if (entry.name === "memory:remember") {
        const mem = entry.payload as AgentMemoryEntry;
        live.set(mem.id, mem);
      } else if (entry.name === "memory:forget") {
        const payload = entry.payload as { id?: string };
        if (payload?.id) {
          live.delete(payload.id);
        }
      }
    }
    return [...live.values()];
  }

  async remember(input: RememberInput): Promise<AgentMemoryEntry> {
    const entry: AgentMemoryEntry = {
      id: `mem-${crypto.randomUUID().slice(0, 8)}`,
      tenantId: input.tenantId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      namespace: input.namespace?.trim() || "general",
      text: input.text.trim(),
      ...(input.tags && input.tags.length > 0 ? { tags: [...input.tags] } : {}),
      ...(input.metadata ? { metadata: structuredClone(input.metadata) } : {}),
      createdAt: this.nowIso(),
    };
    await this.storage.append(this.logKey(input.tenantId), {
      id: entry.id,
      kind: "step",
      name: "memory:remember",
      payload: entry,
      committedAt: entry.createdAt,
    });
    return entry;
  }

  async recall(input: RecallInput): Promise<AgentMemoryEntry[]> {
    const limit = input.limit ?? 5;
    const all = await this.materialize(input.tenantId);
    const filtered = all.filter((entry) => {
      if (input.namespace && entry.namespace !== input.namespace) return false;
      if (input.sessionId && entry.sessionId && entry.sessionId !== input.sessionId) return false;
      return true;
    });

    const scored = filtered
      .map((entry) => ({
        entry,
        score: tokenOverlapScore(input.query, `${entry.namespace} ${entry.tags?.join(" ") ?? ""} ${entry.text}`),
      }))
      .filter((item) => item.score > 0 || !input.query.trim())
      .sort((a, b) => b.score - a.score || b.entry.createdAt.localeCompare(a.entry.createdAt));

    return scored.slice(0, limit).map((item) => item.entry);
  }

  async forget(id: string, tenantId: string): Promise<boolean> {
    const all = await this.materialize(tenantId);
    const exists = all.some((entry) => entry.id === id);
    if (!exists) return false;
    await this.storage.append(this.logKey(tenantId), {
      id: `forget-${crypto.randomUUID().slice(0, 8)}`,
      kind: "step",
      name: "memory:forget",
      payload: { id },
      committedAt: this.nowIso(),
    });
    return true;
  }
}

export interface ProjectoMemoryAdapterOptions {
  baseUrl: string;
  token?: string;
  requireHttps?: boolean;
  fetchImpl?: GatewayFetch;
}

/**
 * Connects `AgentMemoryPort` to Projecto unified memory HTTP routes:
 * - `POST   /api/projecto/memory/remember`
 * - `POST   /api/projecto/memory/search`
 * - `DELETE /api/projecto/memory/:id`
 */
export function createProjectoMemoryAdapter(options: ProjectoMemoryAdapterOptions): AgentMemoryPort {
  const urlCheck = validateSafeEndpointUrl(options.baseUrl, {
    requireHttps: options.requireHttps,
  });
  if (!urlCheck.ok) {
    throw new Error(`Invalid Projecto memory URL (${urlCheck.reason})`);
  }
  const baseUrl = urlCheck.normalized;
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as GatewayFetch);

  const authHeaders = (): Record<string, string> => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (options.token) {
      headers.Authorization = `Bearer ${options.token}`;
    }
    return headers;
  };

  return {
    async remember(input: RememberInput): Promise<AgentMemoryEntry> {
      const res = await fetchImpl(`${baseUrl}/api/projecto/memory/remember`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify(input),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`Projecto memory remember HTTP ${res.status}: ${detail.slice(0, 200)}`);
      }
      return (await res.json()) as AgentMemoryEntry;
    },

    async recall(input: RecallInput): Promise<AgentMemoryEntry[]> {
      const res = await fetchImpl(`${baseUrl}/api/projecto/memory/search`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify(input),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`Projecto memory search HTTP ${res.status}: ${detail.slice(0, 200)}`);
      }
      const data = (await res.json()) as AgentMemoryEntry[] | { entries?: AgentMemoryEntry[] };
      return Array.isArray(data) ? data : (data.entries ?? []);
    },

    async forget(id: string, tenantId: string): Promise<boolean> {
      const res = await fetchImpl(
        `${baseUrl}/api/projecto/memory/${encodeURIComponent(id)}?tenantId=${encodeURIComponent(tenantId)}`,
        {
          method: "DELETE",
          headers: authHeaders(),
        },
      );
      if (res.status === 404) return false;
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`Projecto memory forget HTTP ${res.status}: ${detail.slice(0, 200)}`);
      }
      return true;
    },
  };
}

export interface AgentCoreMemoryAdapterOptions {
  /** Drop-in hook for `@aws-sdk/client-bedrock-agentcore` memory commands. */
  invokeMemory?: (
    op: "remember" | "recall" | "forget",
    payload: Record<string, unknown>,
  ) => Promise<unknown>;
  /** Optional HTTP endpoint alternative for proxied AgentCore Memory calls. */
  endpointUrl?: string;
  /** Require `https:` when using `endpointUrl`. */
  requireHttps?: boolean;
  /** Optional async auth header factory (e.g. SigV4 / bearer token). */
  getAuthHeaders?: () => Promise<Record<string, string>> | Record<string, string>;
  fetchImpl?: GatewayFetch;
}

/**
 * Connects `AgentMemoryPort` to AWS Bedrock AgentCore Memory via either a direct SDK callback
 * or an authenticated HTTP endpoint.
 */
export function createAgentCoreMemoryAdapter(options: AgentCoreMemoryAdapterOptions): AgentMemoryPort {
  if (!options.invokeMemory && !options.endpointUrl) {
    throw new Error("createAgentCoreMemoryAdapter requires either invokeMemory or endpointUrl");
  }
  let validatedEndpointUrl: string | undefined;
  if (options.endpointUrl) {
    const endpointCheck = validateSafeEndpointUrl(options.endpointUrl, {
      requireHttps: options.requireHttps,
      trimTrailingSlashes: false,
    });
    if (!endpointCheck.ok) {
      throw new Error(`Invalid AgentCore memory URL (${endpointCheck.reason})`);
    }
    validatedEndpointUrl = endpointCheck.normalized;
  }
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as GatewayFetch);

  const call = async <T>(op: "remember" | "recall" | "forget", payload: Record<string, unknown>): Promise<T> => {
    if (options.invokeMemory) {
      return (await options.invokeMemory(op, payload)) as T;
    }
    const authHeaders = options.getAuthHeaders ? await options.getAuthHeaders() : {};
    const res = await fetchImpl(validatedEndpointUrl!, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders },
      body: JSON.stringify({ op, payload }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`AgentCore memory ${op} HTTP ${res.status}: ${detail.slice(0, 200)}`);
    }
    return (await res.json()) as T;
  };

  return {
    remember: (input) => call<AgentMemoryEntry>("remember", input as unknown as Record<string, unknown>),
    async recall(input) {
      const res = await call<AgentMemoryEntry[] | { entries?: AgentMemoryEntry[] }>(
        "recall",
        input as unknown as Record<string, unknown>,
      );
      return Array.isArray(res) ? res : (res?.entries ?? []);
    },
    async forget(id, tenantId) {
      const res = await call<boolean | { deleted?: boolean }>("forget", { id, tenantId });
      return typeof res === "boolean" ? res : Boolean(res?.deleted);
    },
  };
}

export interface MemoryRecallHookOptions {
  namespace?: string;
  limit?: number;
  persistTurns?: boolean;
}

/**
 * `HarnessHook` that automatically recalls top-K relevant memories before each model call
 * and commits compact turn summaries on `onTurnComplete`.
 */
export function createMemoryRecallHook(
  memory: AgentMemoryPort,
  options: MemoryRecallHookOptions = {},
): HarnessHook {
  const limit = options.limit ?? 4;
  const persistTurns = options.persistTurns ?? true;
  const markerPrefix = "[recalled-memory]";

  return {
    name: "agent-memory-recall",
    async beforeModel(ctx: HarnessTurnContext): Promise<void> {
      const latestUser = [...ctx.messages].reverse().find((m) => m.role === "user");
      if (!latestUser?.content.trim()) return;

      const recalled = await memory.recall({
        tenantId: ctx.tenantId,
        sessionId: ctx.sessionId,
        namespace: options.namespace,
        query: latestUser.content,
        limit,
      });
      if (recalled.length === 0) return;

      const block = `${markerPrefix}\n${recalled.map((m) => `- [${m.namespace}] ${m.text}`).join("\n")}`;
      const existingIdx = ctx.messages.findIndex(
        (m) => m.role === "system" && m.content.startsWith(markerPrefix),
      );
      if (existingIdx >= 0) {
        ctx.messages[existingIdx] = { role: "system", content: block };
      } else {
        ctx.messages.unshift({ role: "system", content: block });
      }
    },
    async onTurnComplete(ctx: HarnessTurnContext, trajectory): Promise<void> {
      if (!persistTurns) return;
      const lastAssistant = [...ctx.messages].reverse().find((m) => m.role === "assistant");
      if (!lastAssistant?.content.trim()) return;
      const toolNames = trajectory.map((t) => `${t.toolName}:${t.status}`).join(", ");
      const summary = toolNames
        ? `Turn ${ctx.turn}: ${lastAssistant.content.slice(0, 240)} (tools: ${toolNames})`
        : `Turn ${ctx.turn}: ${lastAssistant.content.slice(0, 240)}`;
      await memory.remember({
        tenantId: ctx.tenantId,
        sessionId: ctx.sessionId,
        namespace: options.namespace ?? "turns",
        text: summary,
        tags: ["turn-summary"],
      });
    },
  };
}

/**
 * Exposes `memory_remember` and `memory_recall` across `pi-codemode`, model `ToolSpec[]`,
 * and Strands `AgentHarness` `ToolHandler` maps.
 */
export function createMemoryTools(
  memory: AgentMemoryPort,
  defaults: { tenantId: string; namespace?: string; sessionId?: string },
): {
  codemodeTools: PiCodemodeTool[];
  toolSpecs: ToolSpec[];
  harnessTools: Record<string, ToolHandler>;
} {
  const rememberExec = async (rawArgs: unknown) => {
    const args = (rawArgs ?? {}) as { text?: string; namespace?: string; tags?: string[] };
    if (!args.text || !args.text.trim()) {
      throw new Error("memory_remember requires non-empty text");
    }
    return memory.remember({
      tenantId: defaults.tenantId,
      sessionId: defaults.sessionId,
      namespace: args.namespace ?? defaults.namespace,
      text: args.text,
      tags: args.tags,
    });
  };

  const recallExec = async (rawArgs: unknown) => {
    const args = (rawArgs ?? {}) as { query?: string; namespace?: string; limit?: number };
    return memory.recall({
      tenantId: defaults.tenantId,
      sessionId: defaults.sessionId,
      namespace: args.namespace ?? defaults.namespace,
      query: args.query ?? "",
      limit: args.limit ?? 5,
    });
  };

  const toolSpecs: ToolSpec[] = [
    {
      name: "memory_remember",
      description: "Persist a concise fact or decision into scoped durable agent memory.",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string" },
          namespace: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
        },
        required: ["text"],
      },
    },
    {
      name: "memory_recall",
      description: "Search scoped durable agent memory by natural-language query.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
          namespace: { type: "string" },
          limit: { type: "number" },
        },
        required: ["query"],
      },
    },
  ];

  const codemodeTools: PiCodemodeTool[] = [
    { name: "memory_remember", description: toolSpecs[0]!.description, execute: (args) => rememberExec(args) },
    { name: "memory_recall", description: toolSpecs[1]!.description, execute: (args) => recallExec(args) },
  ];

  const harnessTools: Record<string, ToolHandler> = {
    memory_remember: (args) => rememberExec(args),
    memory_recall: (args) => recallExec(args),
  };

  return { codemodeTools, toolSpecs, harnessTools };
}
