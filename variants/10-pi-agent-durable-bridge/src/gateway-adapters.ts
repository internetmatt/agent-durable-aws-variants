import crypto from "node:crypto";
import {
  validateSafeEndpointUrl,
  type ChatMessage,
  type HarnessTurnContext,
  type SiteVisibility,
  type ToolCallRequest,
} from "@agent-durable/contracts";
import {
  createAnthropicModelAdapter,
  createGeminiModelAdapter,
  formatW3cTraceparent,
  type ModelAdapter,
  type ModelTurnOutput,
  type ProviderFetch,
  type ToolSpec,
} from "@agent-durable/variant-01-strands-harness";

export { formatW3cTraceparent };

export interface GatewayFetchResponse {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
  text(): Promise<string>;
}

/**
 * Minimal fetch contract compatible with global `fetch` and test doubles.
 * Extends `ProviderFetch` with optional response `headers` for reading cost headers.
 */
export type GatewayFetch = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<GatewayFetchResponse>;

export interface LiteLLMModelAdapterOptions {
  baseUrl: string;
  model: string;
  apiKey?: string;
  tools?: ToolSpec[];
  tags?: string[];
  extraHeaders?: Record<string, string>;
  propagateTraceparent?: boolean;
  temperature?: number;
  maxTokens?: number;
  visibility?: SiteVisibility;
  fetchImpl?: GatewayFetch;
}

export interface OpenRouterModelAdapterOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  tools?: ToolSpec[];
  tags?: string[];
  referer?: string;
  title?: string;
  extraHeaders?: Record<string, string>;
  propagateTraceparent?: boolean;
  temperature?: number;
  maxTokens?: number;
  visibility?: SiteVisibility;
  fetchImpl?: GatewayFetch;
}

export interface ColabModelAdapterOptions {
  baseUrl: string;
  model: string;
  apiKey?: string;
  tools?: ToolSpec[];
  tags?: string[];
  extraHeaders?: Record<string, string>;
  propagateTraceparent?: boolean;
  temperature?: number;
  maxTokens?: number;
  visibility?: SiteVisibility;
  fetchImpl?: GatewayFetch;
}

export type CreditProviderName = "litellm" | "openrouter" | "anthropic" | "gemini" | "colab";

export interface ResolvedModelAdapter {
  provider: CreditProviderName;
  modelName: string;
  adapter: ModelAdapter;
}

export interface ResolveModelAdapterOptions {
  provider?: CreditProviderName;
  tools?: ToolSpec[];
  tags?: string[];
  propagateTraceparent?: boolean;
  temperature?: number;
  maxTokens?: number;
  visibility?: SiteVisibility;
  fetchImpl?: GatewayFetch;
}

/**
 * Normalizes a gateway base URL so both bare origins (`http://host:4000`) and versioned bases
 * (`http://host:4000/v1`, `https://openrouter.ai/api/v1`) resolve cleanly without double `/v1`.
 */
export function normalizeChatCompletionsUrl(
  baseUrl: string,
  options: { visibility?: SiteVisibility; requireHttps?: boolean } = {},
): string {
  const requireHttps =
    options.requireHttps ??
    (options.visibility === "private" || options.visibility === "public");
  const check = validateSafeEndpointUrl(baseUrl, { requireHttps });
  if (!check.ok) {
    throw new Error(`Invalid LiteLLM gateway URL (${check.reason})`);
  }
  const trimmed = check.normalized;
  if (trimmed.endsWith("/chat/completions")) {
    return trimmed;
  }
  if (trimmed.endsWith("/v1")) {
    return `${trimmed}/chat/completions`;
  }
  return `${trimmed}/v1/chat/completions`;
}

function safeParseToolArgs(rawArgs: string | Record<string, unknown> | undefined): Record<string, unknown> {
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    return rawArgs;
  }
  if (typeof rawArgs !== "string" || !rawArgs.trim()) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(rawArgs);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { raw: rawArgs };
  }
}

function parseCostNumber(raw: string | number | null | undefined): number | undefined {
  if (raw === null || raw === undefined || raw === "") {
    return undefined;
  }
  const value = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function extractChoiceText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
          return (part as { text: string }).text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/**
 * Full OpenAI-compatible gateway adapter for LiteLLM Proxy (and compatible routers):
 * - Sends OpenAI `tools` function-calling definitions
 * - Attaches LiteLLM observability `metadata` (`trace_id`, `session_id`, `tenant_id`, `tags`)
 * - Parses `choices[0].message.tool_calls` safely into `ToolCallRequest[]`
 * - Extracts `estimatedCostUsd` from `x-litellm-response-cost`, `x-openrouter-cost`, or `usage.cost`
 */
export function createLiteLLMModelAdapter(options: LiteLLMModelAdapterOptions): ModelAdapter {
  const endpoint = normalizeChatCompletionsUrl(options.baseUrl, {
    visibility: options.visibility,
  });
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as GatewayFetch);

  return async (messages: ChatMessage[], ctx: HarnessTurnContext): Promise<ModelTurnOutput> => {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(options.extraHeaders ?? {}),
    };
    if (options.apiKey) {
      headers.Authorization = `Bearer ${options.apiKey}`;
    }
    const hasTraceparent = Object.keys(headers).some((k) => k.toLowerCase() === "traceparent");
    if (options.propagateTraceparent !== false && ctx.traceId && !hasTraceparent) {
      headers.traceparent = formatW3cTraceparent(
        ctx.traceId,
        `${ctx.sessionId}:${ctx.turn}:${options.model}`,
      );
    }

    const payload: Record<string, unknown> = {
      model: options.model,
      messages: messages.map((m) => ({
        role: m.role === "tool" ? "user" : m.role,
        content: m.toolName ? `[tool:${m.toolName}] ${m.content}` : m.content,
      })),
      stream: false,
      metadata: {
        trace_id: ctx.traceId,
        session_id: ctx.sessionId,
        tenant_id: ctx.tenantId,
        ...(options.tags && options.tags.length > 0 ? { tags: options.tags } : {}),
      },
    };

    if (options.tools && options.tools.length > 0) {
      payload.tools = options.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
    }
    if (options.temperature !== undefined) {
      payload.temperature = options.temperature;
    }
    if (options.maxTokens !== undefined) {
      payload.max_tokens = options.maxTokens;
    }

    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`LiteLLM gateway HTTP ${res.status}: ${detail.slice(0, 240)}`);
    }

    const data = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: unknown;
          tool_calls?: Array<{
            id?: string;
            type?: string;
            function?: {
              name?: string;
              arguments?: string | Record<string, unknown>;
            };
          }>;
        };
      }>;
      usage?: {
        total_tokens?: number;
        prompt_tokens?: number;
        completion_tokens?: number;
        cost?: number | string;
      };
    };

    const message = data.choices?.[0]?.message;
    const text = extractChoiceText(message?.content);
    const rawToolCalls = message?.tool_calls ?? [];
    const toolCalls: ToolCallRequest[] = rawToolCalls
      .filter((tc) => Boolean(tc.function?.name))
      .map((tc) => ({
        callId: tc.id ?? `llm-${crypto.randomUUID().slice(0, 8)}`,
        toolName: tc.function!.name!,
        args: safeParseToolArgs(tc.function?.arguments),
      }));

    const tokensUsed =
      data.usage?.total_tokens ??
      ((data.usage?.prompt_tokens ?? 0) + (data.usage?.completion_tokens ?? 0));

    const headerCost =
      parseCostNumber(res.headers?.get("x-litellm-response-cost")) ??
      parseCostNumber(res.headers?.get("x-openrouter-cost"));
    const bodyCost = parseCostNumber(data.usage?.cost);
    const estimatedCostUsd = headerCost ?? bodyCost;

    return {
      text,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      tokensUsed,
      ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
    };
  };
}

/**
 * OpenRouter adapter built on top of `createLiteLLMModelAdapter`.
 * Sets `HTTP-Referer` and `X-Title` headers and defaults to `https://openrouter.ai/api/v1`.
 */
export function createOpenRouterModelAdapter(options: OpenRouterModelAdapterOptions): ModelAdapter {
  return createLiteLLMModelAdapter({
    baseUrl: options.baseUrl ?? "https://openrouter.ai/api/v1",
    model: options.model ?? "anthropic/claude-sonnet-4",
    apiKey: options.apiKey,
    tools: options.tools,
    tags: options.tags,
    propagateTraceparent: options.propagateTraceparent,
    temperature: options.temperature,
    maxTokens: options.maxTokens,
    fetchImpl: options.fetchImpl,
    extraHeaders: {
      "HTTP-Referer": options.referer ?? "https://github.com/internetmatt/agent-durable-aws-variants",
      "X-Title": options.title ?? "agent-durable-pi-bridge",
      ...(options.extraHeaders ?? {}),
    },
  });
}

/**
 * Colab / tunnelled GPU adapter (vLLM, Ollama, llama.cpp behind ngrok or Cloudflare Tunnel).
 * Sets `ngrok-skip-browser-warning: "true"` and optional bearer token auth.
 */
export function createColabModelAdapter(options: ColabModelAdapterOptions): ModelAdapter {
  return createLiteLLMModelAdapter({
    baseUrl: options.baseUrl,
    model: options.model,
    apiKey: options.apiKey,
    tools: options.tools,
    tags: options.tags,
    propagateTraceparent: options.propagateTraceparent,
    temperature: options.temperature,
    maxTokens: options.maxTokens,
    fetchImpl: options.fetchImpl,
    extraHeaders: {
      "ngrok-skip-browser-warning": "true",
      ...(options.extraHeaders ?? {}),
    },
  });
}

function normalizeProviderName(raw: string | undefined): CreditProviderName | undefined {
  const value = (raw ?? "").trim().toLowerCase();
  if (
    value === "litellm" ||
    value === "openrouter" ||
    value === "anthropic" ||
    value === "gemini" ||
    value === "colab"
  ) {
    return value;
  }
  return undefined;
}

/**
 * Resolves a concrete `ModelAdapter` from environment variables (or explicit provider override).
 * Auto-detection precedence:
 *   `LITELLM_BASE_URL` -> `OPENROUTER_API_KEY` -> `ANTHROPIC_API_KEY` -> `GEMINI_API_KEY` -> `COLAB_API_BASE_URL`
 * Never logs or returns secret values.
 */
export function resolveModelAdapterFromEnv(
  env: Record<string, string | undefined>,
  options: ResolveModelAdapterOptions = {},
): ResolvedModelAdapter | null {
  const requested = options.provider ?? normalizeProviderName(env.MODEL_PROVIDER);
  const resolvedProvider: CreditProviderName | undefined =
    requested ??
    (env.LITELLM_BASE_URL
      ? "litellm"
      : env.OPENROUTER_API_KEY
        ? "openrouter"
        : env.ANTHROPIC_API_KEY
          ? "anthropic"
          : env.GEMINI_API_KEY
            ? "gemini"
            : env.COLAB_API_BASE_URL
              ? "colab"
              : undefined);

  if (!resolvedProvider) {
    return null;
  }

  switch (resolvedProvider) {
    case "litellm": {
      if (!env.LITELLM_BASE_URL) return null;
      const modelName = env.LITELLM_MODEL ?? "default";
      return {
        provider: "litellm",
        modelName,
        adapter: createLiteLLMModelAdapter({
          baseUrl: env.LITELLM_BASE_URL,
          model: modelName,
          apiKey: env.LITELLM_API_KEY,
          tools: options.tools,
          tags: options.tags,
          propagateTraceparent: options.propagateTraceparent,
          temperature: options.temperature,
          maxTokens: options.maxTokens,
          fetchImpl: options.fetchImpl,
        }),
      };
    }
    case "openrouter": {
      if (!env.OPENROUTER_API_KEY) return null;
      const modelName = env.OPENROUTER_MODEL ?? "anthropic/claude-sonnet-4";
      return {
        provider: "openrouter",
        modelName,
        adapter: createOpenRouterModelAdapter({
          apiKey: env.OPENROUTER_API_KEY,
          baseUrl: env.OPENROUTER_BASE_URL,
          model: modelName,
          tools: options.tools,
          tags: options.tags,
          propagateTraceparent: options.propagateTraceparent,
          referer: env.OPENROUTER_REFERER,
          title: env.OPENROUTER_TITLE,
          temperature: options.temperature,
          maxTokens: options.maxTokens,
          fetchImpl: options.fetchImpl,
        }),
      };
    }
    case "anthropic": {
      if (!env.ANTHROPIC_API_KEY) return null;
      const modelName = env.ANTHROPIC_MODEL ?? "claude-sonnet-4-20250514";
      return {
        provider: "anthropic",
        modelName,
        adapter: createAnthropicModelAdapter({
          apiKey: env.ANTHROPIC_API_KEY,
          model: modelName,
          maxTokens: options.maxTokens,
          tools: options.tools,
          fetchImpl: options.fetchImpl as unknown as ProviderFetch | undefined,
        }),
      };
    }
    case "gemini": {
      if (!env.GEMINI_API_KEY) return null;
      const modelName = env.GEMINI_MODEL ?? "gemini-2.5-flash";
      return {
        provider: "gemini",
        modelName,
        adapter: createGeminiModelAdapter({
          apiKey: env.GEMINI_API_KEY,
          model: modelName,
          tools: options.tools,
          fetchImpl: options.fetchImpl as unknown as ProviderFetch | undefined,
        }),
      };
    }
    case "colab": {
      if (!env.COLAB_API_BASE_URL) return null;
      const modelName = env.COLAB_MODEL ?? "default";
      return {
        provider: "colab",
        modelName,
        adapter: createColabModelAdapter({
          baseUrl: env.COLAB_API_BASE_URL,
          model: modelName,
          apiKey: env.COLAB_API_KEY,
          tools: options.tools,
          tags: options.tags,
          propagateTraceparent: options.propagateTraceparent,
          temperature: options.temperature,
          maxTokens: options.maxTokens,
          fetchImpl: options.fetchImpl,
        }),
      };
    }
  }
}
