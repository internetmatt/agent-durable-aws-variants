import { validateSafeEndpointUrl } from "@agent-durable/contracts";
import type { ToolHandler, ToolSpec } from "@agent-durable/variant-01-strands-harness";
import type { GatewayFetch } from "./gateway-adapters.js";
import type {
  PiCodemodeOutputItem,
  PiCodemodeResult,
  PiCodemodeSandboxLike,
  PiCodemodeTool,
} from "./pi-codemode-adapter.js";

export interface AgentCoreGatewayToolsOptions {
  /** AgentCore Gateway MCP HTTP endpoint URL. */
  gatewayUrl: string;
  /** Require `https:` for the gateway endpoint. */
  requireHttps?: boolean;
  /** Optional static bearer token (e.g. from Cognito / IAM token exchange). */
  authToken?: string;
  /** Optional async header provider (e.g. SigV4 signer or token refresher). */
  getAuthHeaders?: () => Promise<Record<string, string>> | Record<string, string>;
  /** Optional injectable fetch implementation for tests or custom transports. */
  fetchImpl?: GatewayFetch;
}

export interface AgentCoreGatewayToolBundle {
  codemodeTools: PiCodemodeTool[];
  toolSpecs: ToolSpec[];
  harnessTools: Record<string, ToolHandler>;
}

interface JsonRpcResponse<T> {
  jsonrpc?: string;
  id?: string | number | null;
  result?: T;
  error?: { code?: number; message?: string; data?: unknown };
}

interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface McpToolCallResult {
  content?: Array<{ type?: string; text?: string; [key: string]: unknown }>;
  structuredContent?: unknown;
  isError?: boolean;
}

function unwrapMcpContent(result: McpToolCallResult): unknown {
  if (result.structuredContent !== undefined) {
    return result.structuredContent;
  }
  const blocks = result.content ?? [];
  if (blocks.length === 0) {
    return null;
  }
  if (blocks.length === 1 && blocks[0]?.type === "text" && typeof blocks[0].text === "string") {
    const text = blocks[0].text.trim();
    if ((text.startsWith("{") && text.endsWith("}")) || (text.startsWith("[") && text.endsWith("]"))) {
      try {
        return JSON.parse(text);
      } catch {
        return blocks[0].text;
      }
    }
    return blocks[0].text;
  }
  return blocks;
}

/**
 * Connects to an AWS Bedrock AgentCore Gateway MCP HTTP endpoint via JSON-RPC 2.0
 * (`tools/list`, `tools/call`) and adapts discovered tools into:
 * - `codemodeTools` (`PiCodemodeTool[]` for `createCodemodeToolHandler`)
 * - `toolSpecs` (`ToolSpec[]` for LiteLLM / OpenRouter / Claude / Gemini)
 * - `harnessTools` (`Record<string, ToolHandler>` for Strands `AgentHarness`)
 */
export function createAgentCoreGatewayTools(options: AgentCoreGatewayToolsOptions): {
  listTools(): Promise<AgentCoreGatewayToolBundle>;
  callTool(name: string, args: unknown): Promise<unknown>;
} {
  const urlCheck = validateSafeEndpointUrl(options.gatewayUrl, {
    requireHttps: options.requireHttps,
    trimTrailingSlashes: false,
  });
  if (!urlCheck.ok) {
    throw new Error(`Invalid AgentCore Gateway URL (${urlCheck.reason})`);
  }
  const gatewayUrl = urlCheck.normalized;
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as GatewayFetch);
  let nextRpcId = 1;

  const rpc = async <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
    const authHeaders = options.getAuthHeaders ? await options.getAuthHeaders() : {};
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...authHeaders,
    };
    if (options.authToken && !headers.Authorization) {
      headers.Authorization = `Bearer ${options.authToken}`;
    }

    const res = await fetchImpl(gatewayUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextRpcId++,
        method,
        params,
      }),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`AgentCore Gateway HTTP ${res.status} on ${method}: ${detail.slice(0, 240)}`);
    }

    const payload = (await res.json()) as JsonRpcResponse<T>;
    if (payload.error) {
      throw new Error(
        `AgentCore Gateway RPC error (${payload.error.code ?? "unknown"}) on ${method}: ${payload.error.message ?? "error"}`,
      );
    }
    return payload.result as T;
  };

  const callTool = async (name: string, args: unknown): Promise<unknown> => {
    const normalizedArgs =
      args && typeof args === "object" && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : {};
    const result = await rpc<McpToolCallResult>("tools/call", {
      name,
      arguments: normalizedArgs,
    });
    const unwrapped = unwrapMcpContent(result ?? {});
    if (result?.isError) {
      const message = typeof unwrapped === "string" ? unwrapped : JSON.stringify(unwrapped);
      throw new Error(`AgentCore Gateway tool "${name}" failed: ${message}`);
    }
    return unwrapped;
  };

  const listTools = async (): Promise<AgentCoreGatewayToolBundle> => {
    const listed = await rpc<{ tools?: McpToolDescriptor[] }>("tools/list", {});
    const descriptors = listed?.tools ?? [];
    const codemodeTools: PiCodemodeTool[] = [];
    const toolSpecs: ToolSpec[] = [];
    const harnessTools: Record<string, ToolHandler> = {};

    for (const tool of descriptors) {
      const description = tool.description ?? `AgentCore Gateway tool ${tool.name}`;
      const parameters = tool.inputSchema ?? { type: "object", properties: {} };

      codemodeTools.push({
        name: tool.name,
        description,
        execute: async (args) => callTool(tool.name, args),
      });
      toolSpecs.push({
        name: tool.name,
        description,
        parameters,
      });
      harnessTools[tool.name] = async (args) => callTool(tool.name, args);
    }

    return { codemodeTools, toolSpecs, harnessTools };
  };

  return { listTools, callTool };
}

export interface AgentCoreCodeInterpreterResponse {
  stdout?: string;
  stderr?: string;
  result?: unknown;
  exitCode?: number;
  error?: string;
}

export interface AgentCoreCodeInterpreterOptions {
  /**
   * Drop-in hook for `@aws-sdk/client-bedrock-agentcore` (`InvokeCodeInterpreterCommand`)
   * without adding the AWS SDK as a required dependency.
   */
  invokeCodeInterpreter?: (input: {
    code: string;
    language: string;
    sessionId?: string;
    signal?: AbortSignal;
  }) => Promise<AgentCoreCodeInterpreterResponse>;
  /** Optional HTTP endpoint alternative when calling an AgentCore proxy or local runner. */
  endpointUrl?: string;
  /** Require `https:` when using `endpointUrl`. */
  requireHttps?: boolean;
  /** Optional async auth header factory (e.g. SigV4 / bearer token). */
  getAuthHeaders?: () => Promise<Record<string, string>> | Record<string, string>;
  /** Optional static session identifier reused across executions. */
  sessionId?: string;
  /** Runtime language passed to AgentCore Code Interpreter (defaults to `"javascript"`). */
  language?: string;
  /** Optional injectable fetch implementation for HTTP mode. */
  fetchImpl?: GatewayFetch;
  /** Optional cleanup hook invoked on `sandbox.close()`. */
  onClose?: () => Promise<void> | void;
}

/**
 * Adapts AWS Bedrock AgentCore Code Interpreter into `PiCodemodeSandboxLike` so it can swap
 * in 1-for-1 with local `@earendil-works/pi-codemode` `CodemodeSandbox` inside
 * `createCodemodeToolHandler(...)`.
 */
export function createAgentCoreCodeInterpreterSandbox(
  options: AgentCoreCodeInterpreterOptions,
): PiCodemodeSandboxLike {
  if (!options.invokeCodeInterpreter && !options.endpointUrl) {
    throw new Error(
      "createAgentCoreCodeInterpreterSandbox requires either invokeCodeInterpreter or endpointUrl",
    );
  }
  let validatedEndpointUrl: string | undefined;
  if (options.endpointUrl) {
    const endpointCheck = validateSafeEndpointUrl(options.endpointUrl, {
      requireHttps: options.requireHttps,
      trimTrailingSlashes: false,
    });
    if (!endpointCheck.ok) {
      throw new Error(`Invalid AgentCore Code Interpreter URL (${endpointCheck.reason})`);
    }
    validatedEndpointUrl = endpointCheck.normalized;
  }
  const language = options.language ?? "javascript";
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as GatewayFetch);

  return {
    async execute(code: string, opts?: { signal?: AbortSignal }): Promise<PiCodemodeResult> {
      const startMs = Date.now();
      let response: AgentCoreCodeInterpreterResponse;

      if (options.invokeCodeInterpreter) {
        response = await options.invokeCodeInterpreter({
          code,
          language,
          sessionId: options.sessionId,
          signal: opts?.signal,
        });
      } else {
        const authHeaders = options.getAuthHeaders ? await options.getAuthHeaders() : {};
        const res = await fetchImpl(validatedEndpointUrl!, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...authHeaders,
          },
          body: JSON.stringify({
            code,
            language,
            ...(options.sessionId ? { sessionId: options.sessionId } : {}),
          }),
        });
        if (!res.ok) {
          const detail = await res.text().catch(() => "");
          return {
            ok: false,
            error: {
              kind: "agentcore_http_error",
              message: `AgentCore Code Interpreter HTTP ${res.status}: ${detail.slice(0, 240)}`,
            },
            output: [],
            calls: [
              {
                tool: "agentcore.code_interpreter",
                durationMs: Math.max(0, Date.now() - startMs),
                ok: false,
                error: `HTTP ${res.status}`,
              },
            ],
          };
        }
        response = (await res.json()) as AgentCoreCodeInterpreterResponse;
      }

      const output: PiCodemodeOutputItem[] = [];
      if (response.stdout) {
        output.push({ type: "text", text: response.stdout });
      }
      if (response.stderr) {
        output.push({ type: "text", text: response.stderr, console: true });
      }

      const failed = Boolean(response.error) || (response.exitCode !== undefined && response.exitCode !== 0);
      const durationMs = Math.max(0, Date.now() - startMs);
      const errorMessage = failed
        ? response.error ?? (response.stderr || `exit code ${response.exitCode}`)
        : undefined;

      return {
        ok: !failed,
        ...(response.result !== undefined ? { value: response.result } : {}),
        ...(failed
          ? {
              error: {
                kind: "agentcore_execution_error",
                message: errorMessage ?? "execution failed",
              },
            }
          : {}),
        output,
        calls: [
          {
            tool: "agentcore.code_interpreter",
            durationMs,
            ok: !failed,
            ...(errorMessage ? { error: errorMessage } : {}),
          },
        ],
      };
    },
    async close(): Promise<void> {
      await options.onClose?.();
    },
  };
}
