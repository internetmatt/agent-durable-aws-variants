import crypto from "node:crypto";
import type { ChatMessage, ToolCallRequest } from "@agent-durable/contracts";
import type { ModelAdapter, ModelTurnOutput } from "./index.js";

export type ProviderFetch = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/**
 * Google AI Studio (Gemini) ModelAdapter — zero external deps, uses GEMINI_API_KEY.
 * Default endpoint: https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent
 */
export function createGeminiModelAdapter(options: {
  apiKey: string;
  model?: string;
  tools?: ToolSpec[];
  fetchImpl?: ProviderFetch;
}): ModelAdapter {
  const model = options.model ?? "gemini-2.5-flash";
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as ProviderFetch);

  return async (messages: ChatMessage[]): Promise<ModelTurnOutput> => {
    const systemText = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");

    const contents = messages
      .filter((m) => m.role !== "system")
      .map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.toolName ? `[tool:${m.toolName}] ${m.content}` : m.content }],
      }));

    const payload: Record<string, unknown> = { contents };
    if (systemText) {
      payload.systemInstruction = { parts: [{ text: systemText }] };
    }
    if (options.tools && options.tools.length > 0) {
      payload.tools = [
        {
          functionDeclarations: options.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
      ];
    }

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": options.apiKey,
      },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`Gemini API HTTP ${res.status}: ${detail.slice(0, 240)}`);
    }

    const data = (await res.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{ text?: string; functionCall?: { name: string; args?: Record<string, unknown> } }>;
        };
      }>;
      usageMetadata?: { totalTokenCount?: number };
    };

    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const text = parts
      .map((p) => p.text ?? "")
      .filter(Boolean)
      .join("\n");
    const toolCalls: ToolCallRequest[] = parts
      .filter((p) => Boolean(p.functionCall))
      .map((p) => ({
        callId: `gem-${crypto.randomUUID().slice(0, 8)}`,
        toolName: p.functionCall!.name,
        args: p.functionCall!.args ?? {},
      }));

    return {
      text,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      tokensUsed: data.usageMetadata?.totalTokenCount ?? 0,
    };
  };
}

/**
 * Anthropic Claude Messages API ModelAdapter — zero external deps, uses ANTHROPIC_API_KEY.
 */
export function createAnthropicModelAdapter(options: {
  apiKey: string;
  model?: string;
  maxTokens?: number;
  tools?: ToolSpec[];
  fetchImpl?: ProviderFetch;
}): ModelAdapter {
  const model = options.model ?? "claude-sonnet-4-20250514";
  const maxTokens = options.maxTokens ?? 1024;
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as ProviderFetch);

  return async (messages: ChatMessage[]): Promise<ModelTurnOutput> => {
    const system = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");

    const anthropicMessages = messages
      .filter((m) => m.role !== "system")
      .map((m) => ({
        role: m.role === "assistant" ? "assistant" : "user",
        content: m.toolName ? `[tool:${m.toolName}] ${m.content}` : m.content,
      }));

    const payload: Record<string, unknown> = {
      model,
      max_tokens: maxTokens,
      messages: anthropicMessages,
    };
    if (system) payload.system = system;
    if (options.tools && options.tools.length > 0) {
      payload.tools = options.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
    }

    const res = await fetchImpl("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": options.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`Anthropic API HTTP ${res.status}: ${detail.slice(0, 240)}`);
    }

    const data = (await res.json()) as {
      content?: Array<{
        type: string;
        text?: string;
        id?: string;
        name?: string;
        input?: Record<string, unknown>;
      }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };

    const blocks = data.content ?? [];
    const text = blocks
      .filter((b) => b.type === "text" && b.text)
      .map((b) => b.text!)
      .join("\n");
    const toolCalls: ToolCallRequest[] = blocks
      .filter((b) => b.type === "tool_use" && b.name)
      .map((b) => ({
        callId: b.id ?? `ant-${crypto.randomUUID().slice(0, 8)}`,
        toolName: b.name!,
        args: b.input ?? {},
      }));

    const tokensUsed = (data.usage?.input_tokens ?? 0) + (data.usage?.output_tokens ?? 0);
    return {
      text,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      tokensUsed,
    };
  };
}

/**
 * OpenAI-compatible ModelAdapter for local gateways (e.g. Projecto local inference / vLLM).
 */
export function createOpenAICompatModelAdapter(options: {
  baseUrl: string;
  model: string;
  apiKey?: string;
  fetchImpl?: ProviderFetch;
}): ModelAdapter {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as ProviderFetch);

  return async (messages: ChatMessage[]): Promise<ModelTurnOutput> => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;
    const res = await fetchImpl(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: options.model,
        messages: messages.map((m) => ({
          role: m.role === "tool" ? "user" : m.role,
          content: m.toolName ? `[tool:${m.toolName}] ${m.content}` : m.content,
        })),
        stream: false,
      }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`OpenAI-compat HTTP ${res.status}: ${detail.slice(0, 240)}`);
    }
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { total_tokens?: number };
    };
    return {
      text: data.choices?.[0]?.message?.content ?? "",
      tokensUsed: data.usage?.total_tokens ?? 0,
    };
  };
}
