import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createAnthropicModelAdapter,
  createGeminiModelAdapter,
  createOpenAICompatModelAdapter,
  createTurnContext,
  formatW3cTraceparent,
} from "../src/index.ts";

describe("Variant 01: Gemini (Google AI Studio), Claude (Anthropic), and OpenAI-compat ModelAdapters", () => {
  it("formats requests and parses functionCall tool calls for Google AI Studio (Gemini)", async () => {
    let seenHeaderKey = "";
    const adapter = createGeminiModelAdapter({
      apiKey: "test-gemini-key",
      model: "gemini-2.5-flash",
      fetchImpl: async (_url, init) => {
        seenHeaderKey = init?.headers?.["x-goog-api-key"] ?? "";
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              candidates: [
                {
                  content: {
                    parts: [
                      { text: "Searching repo..." },
                      { functionCall: { name: "repo.search", args: { q: "durable" } } },
                    ],
                  },
                },
              ],
              usageMetadata: { totalTokenCount: 142 },
            };
          },
          async text() {
            return "";
          },
        };
      },
    });

    const out = await adapter([{ role: "user", content: "Find durable code" }], createTurnContext());
    assert.equal(seenHeaderKey, "test-gemini-key");
    assert.equal(out.text, "Searching repo...");
    assert.equal(out.tokensUsed, 142);
    assert.equal(out.toolCalls?.[0]?.toolName, "repo.search");
  });

  it("formats requests and parses tool_use blocks for Anthropic Claude", async () => {
    let seenKey = "";
    const adapter = createAnthropicModelAdapter({
      apiKey: "test-claude-key",
      fetchImpl: async (_url, init) => {
        seenKey = init?.headers?.["x-api-key"] ?? "";
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              content: [
                { type: "text", text: "Planning deploy..." },
                { type: "tool_use", id: "tu-1", name: "deploy.staging", input: { sha: "abc" } },
              ],
              usage: { input_tokens: 80, output_tokens: 45 },
            };
          },
          async text() {
            return "";
          },
        };
      },
    });

    const out = await adapter([{ role: "user", content: "Deploy abc" }], createTurnContext());
    assert.equal(seenKey, "test-claude-key");
    assert.equal(out.tokensUsed, 125);
    assert.equal(out.toolCalls?.[0]?.toolName, "deploy.staging");
  });

  it("calls an OpenAI-compatible local gateway cleanly", async () => {
    const adapter = createOpenAICompatModelAdapter({
      baseUrl: "http://127.0.0.1:8000",
      model: "local-qwen",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return {
            choices: [{ message: { content: "PONG" } }],
            usage: { total_tokens: 12 },
          };
        },
        async text() {
          return "";
        },
      }),
    });

    const out = await adapter([{ role: "user", content: "PING" }], createTurnContext());
    assert.equal(out.text, "PONG");
    assert.equal(out.tokensUsed, 12);
  });

  it("formats W3C traceparent deterministically and preserves valid UUID/32-hex trace IDs", () => {
    const re = /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/;
    const uuidHeader = formatW3cTraceparent("12345678-1234-5678-9abc-def012345678", "sess:1:m");
    assert.match(uuidHeader, re);
    assert.ok(uuidHeader.startsWith("00-12345678123456789abcdef012345678-"));

    const derivedA = formatW3cTraceparent("trace-smoke-1", "sess:1:m");
    const derivedB = formatW3cTraceparent("trace-smoke-1", "sess:1:m");
    const derivedC = formatW3cTraceparent("trace-smoke-1", "sess:2:m");
    assert.match(derivedA, re);
    assert.equal(derivedA, derivedB);
    assert.notEqual(derivedA, derivedC);

    const zeroFallback = formatW3cTraceparent("00000000000000000000000000000000", "sess:1:m");
    assert.match(zeroFallback, re);
    assert.equal(zeroFallback.startsWith("00-00000000000000000000000000000000-"), false);
  });

  it("normalizes /v1 URLs, emits traceparent by default, honors extraHeaders override, and can disable propagation", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = async (url: string, init?: { headers?: Record<string, string> }) => {
      seen.push({ url, headers: init?.headers ?? {} });
      return {
        ok: true,
        status: 200,
        async json() {
          return { choices: [{ message: { content: "OK" } }], usage: { total_tokens: 5 } };
        },
        async text() {
          return "";
        },
      };
    };

    const bare = createOpenAICompatModelAdapter({
      baseUrl: "http://127.0.0.1:8000/",
      model: "default",
      fetchImpl,
    });
    const withV1 = createOpenAICompatModelAdapter({
      baseUrl: "http://127.0.0.1:8000/v1/",
      model: "default",
      extraHeaders: { traceparent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01" },
      fetchImpl,
    });
    const withFull = createOpenAICompatModelAdapter({
      baseUrl: "http://127.0.0.1:8000/v1/chat/completions",
      model: "default",
      propagateTraceparent: false,
      fetchImpl,
    });

    const ctx = createTurnContext({ traceId: "trace-abc-123", sessionId: "s-1", turn: 1 });
    await bare([{ role: "user", content: "hi" }], ctx);
    await withV1([{ role: "user", content: "hi" }], ctx);
    await withFull([{ role: "user", content: "hi" }], ctx);

    assert.equal(seen[0]?.url, "http://127.0.0.1:8000/v1/chat/completions");
    assert.match(seen[0]?.headers.traceparent ?? "", /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    assert.equal(seen[0]?.headers.traceparent, formatW3cTraceparent("trace-abc-123", "s-1:1:default"));

    assert.equal(seen[1]?.url, "http://127.0.0.1:8000/v1/chat/completions");
    assert.equal(
      seen[1]?.headers.traceparent,
      "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01",
    );

    assert.equal(seen[2]?.url, "http://127.0.0.1:8000/v1/chat/completions");
    assert.equal(seen[2]?.headers.traceparent, undefined);

    const manySlashes = createOpenAICompatModelAdapter({
      baseUrl: `http://127.0.0.1:8000${"/".repeat(2000)}`,
      model: "default",
      fetchImpl,
    });
    await manySlashes([{ role: "user", content: "hi" }], ctx);
    assert.equal(seen[3]?.url, "http://127.0.0.1:8000/v1/chat/completions");
  });
});
