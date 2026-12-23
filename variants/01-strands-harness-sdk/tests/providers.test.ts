import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createAnthropicModelAdapter,
  createGeminiModelAdapter,
  createOpenAICompatModelAdapter,
  createTurnContext,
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
});
