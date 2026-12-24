import crypto from "node:crypto";
import {
  createPublicGuideIntervention,
  sha256Hex,
  type HarnessHook,
  type HarnessIntervention,
  type HarnessTurnContext,
  type ToolCallRequest,
  type ToolTrajectorySpan,
} from "@agent-durable/contracts";
import type { ToolHandler } from "@agent-durable/variant-01-strands-harness";

/**
 * Structural tool shape matching `@earendil-works/pi-codemode`.
 */
export interface PiCodemodeTool {
  name: string;
  description?: string;
  execute(args: unknown, opts: { signal?: AbortSignal }): Promise<unknown>;
}

export type PiCodemodeOutputItem =
  | { type: "text"; text: string; console?: boolean }
  | { type: "image"; data: string; mimeType: string };

export interface PiCodemodeCallRecord {
  tool: string;
  durationMs: number;
  ok: boolean;
  error?: string;
}

export interface PiCodemodeResult {
  ok: boolean;
  value?: unknown;
  error?: { kind: string; message: string };
  output: PiCodemodeOutputItem[];
  calls: PiCodemodeCallRecord[];
  store?: Record<string, unknown>;
}

/**
 * Minimal structural interface matching `@earendil-works/pi-codemode`'s `CodemodeSandbox`,
 * `RemoteCodemodeSandbox`, or an AWS Bedrock AgentCore Code Interpreter adapter.
 */
export interface PiCodemodeSandboxLike {
  execute(code: string, opts?: { signal?: AbortSignal }): Promise<PiCodemodeResult>;
  close?(): Promise<void> | void;
}

export interface CodemodeSummary {
  ok: boolean;
  value?: unknown;
  error?: { kind: string; message: string };
  output: PiCodemodeOutputItem[];
  callCount: number;
  blockedCalls: Array<{ tool: string; reason: string }>;
  store?: Record<string, unknown>;
}

export interface CodemodeToolSpec {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: {
      code: { type: "string"; description: string };
    };
    required: ["code"];
  };
}

export interface CodemodeToolAdapterOptions {
  /** Factory creating a sandbox (e.g. `CodemodeSandbox`, `RemoteCodemodeSandbox`, or AgentCore Code Interpreter). */
  createSandbox: (wrappedTools: PiCodemodeTool[]) => PiCodemodeSandboxLike;
  /** Tools exposed inside the sandbox as `tools.<name>(args)`. */
  tools: PiCodemodeTool[];
  /** Observe-only hooks fired for each nested tool call inside the sandbox. */
  hooks?: HarnessHook[];
  /** Active interventions gating nested tool calls (fail-closed on `deny` or `require_approval`). */
  interventions?: HarnessIntervention[];
  /** Optional tool name override (defaults to `"execute_code"`). */
  toolName?: string;
  /** Optional abort signal passed to sandbox execution. */
  signal?: AbortSignal;
  /**
   * When true, enforces the ADR 0001 / `site.descriptor.v1` zero-tool `public-guide` wall:
   * strips all tools, attaches `createPublicGuideIntervention()`, and refuses sandbox execution.
   */
  publicGuide?: boolean;
}

/**
 * Wraps `@earendil-works/pi-codemode` (or any AWS Bedrock AgentCore Code Interpreter matching
 * `PiCodemodeSandboxLike`) as a single context-compact `ToolHandler` for `AgentHarness` or
 * `StrandsDurableAgentDeps`.
 *
 * - Every nested `tools.<name>(args)` call is checked against `interventions` fail-closed
 *   (`deny` and `require_approval` reject before execution and record a `blocked` span).
 * - `hooks.beforeTool` / `hooks.afterTool` emit ordered `ToolTrajectorySpan` records.
 * - Intermediate nested tool payloads stay inside the sandbox; only the compact summary
 *   (`{ ok, value, output, callCount, blockedCalls, store }`) returns to the LLM context.
 */
export function createCodemodeToolHandler(options: CodemodeToolAdapterOptions): {
  toolHandler: ToolHandler;
  codemodeToolSpec: CodemodeToolSpec;
  getTrajectory: () => ToolTrajectorySpan[];
} {
  const toolName = options.toolName ?? "execute_code";
  const hooks = options.hooks ?? [];
  const isPublicGuide = options.publicGuide === true;
  const effectiveTools: PiCodemodeTool[] = isPublicGuide ? [] : options.tools;
  const interventions: HarnessIntervention[] = isPublicGuide
    ? [...(options.interventions ?? []), createPublicGuideIntervention()]
    : [...(options.interventions ?? [])];
  const trajectory: ToolTrajectorySpan[] = [];

  const codemodeToolSpec: CodemodeToolSpec = {
    name: toolName,
    description:
      "Execute JavaScript inside an isolated sandbox with access only to injected tools.* functions. Nested tool payloads remain inside the sandbox; only output and return value enter context.",
    parameters: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description: "Async function body using tools.<name>(args), text(), and return.",
        },
      },
      required: ["code"],
    },
  };

  const toolHandler: ToolHandler = async (
    args: Record<string, unknown>,
    ctx: HarnessTurnContext,
  ): Promise<CodemodeSummary> => {
    if (isPublicGuide) {
      const blockedSpan: ToolTrajectorySpan = {
        index: trajectory.length,
        callId: `pg-${crypto.randomUUID().slice(0, 8)}`,
        toolName,
        status: "blocked",
        durationMs: 0,
        inputDigest: sha256Hex(args).slice(0, 16),
        outputDigest: sha256Hex({ blocked: "public_guide_zero_tool_wall" }).slice(0, 16),
      };
      trajectory.push(blockedSpan);
      for (const hook of hooks) {
        await hook.afterTool?.(ctx, blockedSpan);
      }
      return {
        ok: false,
        error: {
          kind: "public_guide_zero_tool_wall",
          message: `Tool execution denied in zero-tool public-guide mode (${toolName}).`,
        },
        output: [],
        callCount: 0,
        blockedCalls: [{ tool: toolName, reason: "public_guide_zero_tool_wall" }],
      };
    }

    const code = typeof args.code === "string" ? args.code : "";
    if (!code.trim()) {
      return {
        ok: false,
        error: { kind: "validation_error", message: "execute_code requires non-empty string 'code'" },
        output: [],
        callCount: 0,
        blockedCalls: [],
      };
    }

    const blockedCalls: Array<{ tool: string; reason: string }> = [];

    const wrappedTools: PiCodemodeTool[] = effectiveTools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      execute: async (rawToolArgs: unknown, execOpts: { signal?: AbortSignal }) => {
        const normalizedArgs =
          rawToolArgs && typeof rawToolArgs === "object" && !Array.isArray(rawToolArgs)
            ? (rawToolArgs as Record<string, unknown>)
            : { value: rawToolArgs };
        const req: ToolCallRequest = {
          callId: `cm-${crypto.randomUUID().slice(0, 8)}`,
          toolName: tool.name,
          args: normalizedArgs,
        };
        const inputDigest = sha256Hex(normalizedArgs).slice(0, 16);

        for (const intervention of interventions) {
          const decision = await intervention.evaluateTool?.(ctx, req);
          if (!decision || decision.action === "allow") {
            continue;
          }
          if (decision.action === "deny" || decision.action === "require_approval") {
            const reason =
              decision.action === "deny"
                ? decision.reason
                : `approval required (${decision.approvalAction}): ${decision.prompt}`;
            blockedCalls.push({ tool: tool.name, reason });
            const blockedSpan: ToolTrajectorySpan = {
              index: trajectory.length,
              callId: req.callId,
              toolName: tool.name,
              status: "blocked",
              durationMs: 0,
              inputDigest,
              outputDigest: sha256Hex({ blocked: true, reason }).slice(0, 16),
            };
            trajectory.push(blockedSpan);
            for (const hook of hooks) {
              await hook.afterTool?.(ctx, blockedSpan);
            }
            throw new Error(`Codemode tool "${tool.name}" blocked: ${reason}`);
          }
          if (decision.action === "steer") {
            ctx.messages.push({ role: "system", content: decision.instruction });
          }
        }

        for (const hook of hooks) {
          await hook.beforeTool?.(ctx, req);
        }

        const startMs = Date.now();
        try {
          const output = await tool.execute(rawToolArgs, execOpts);
          const span: ToolTrajectorySpan = {
            index: trajectory.length,
            callId: req.callId,
            toolName: tool.name,
            status: "ok",
            durationMs: Math.max(0, Date.now() - startMs),
            inputDigest,
            outputDigest: sha256Hex(output ?? null).slice(0, 16),
          };
          trajectory.push(span);
          for (const hook of hooks) {
            await hook.afterTool?.(ctx, span);
          }
          return output;
        } catch (error) {
          const span: ToolTrajectorySpan = {
            index: trajectory.length,
            callId: req.callId,
            toolName: tool.name,
            status: "error",
            durationMs: Math.max(0, Date.now() - startMs),
            inputDigest,
            outputDigest: sha256Hex(error instanceof Error ? error.message : String(error)).slice(0, 16),
          };
          trajectory.push(span);
          for (const hook of hooks) {
            await hook.afterTool?.(ctx, span);
          }
          throw error;
        }
      },
    }));

    const sandbox = options.createSandbox(wrappedTools);
    try {
      const result = await sandbox.execute(code, { signal: options.signal });
      const summary: CodemodeSummary = {
        ok: result.ok,
        ...(result.value !== undefined ? { value: result.value } : {}),
        ...(result.error !== undefined ? { error: result.error } : {}),
        output: result.output,
        callCount: result.calls.length,
        blockedCalls,
        ...(result.store !== undefined ? { store: result.store } : {}),
      };
      return summary;
    } finally {
      await sandbox.close?.();
    }
  };

  return {
    toolHandler,
    codemodeToolSpec,
    getTrajectory: () => [...trajectory],
  };
}

/**
 * Convenience constructor for zero-tool, read-only `public-guide` endpoints (ADR 0001 /
 * `site.descriptor.v1`). Refuses every tool and sandbox invocation by construction.
 */
export function createPublicGuideCodemodeHandler(options: {
  hooks?: HarnessHook[];
  toolName?: string;
} = {}) {
  return createCodemodeToolHandler({
    tools: [],
    hooks: options.hooks,
    toolName: options.toolName,
    publicGuide: true,
    createSandbox: () => {
      throw new Error("public_guide_zero_tool_wall:sandbox_forbidden");
    },
  });
}
