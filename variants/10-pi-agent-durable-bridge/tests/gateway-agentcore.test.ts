import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { HarnessTurnContext } from "@agent-durable/contracts";
import {
  createAgentCoreCodeInterpreterSandbox,
  createAgentCoreGatewayTools,
  createCodemodeToolHandler,
  createColabModelAdapter,
  createLiteLLMModelAdapter,
  createOpenRouterModelAdapter,
  formatW3cTraceparent,
  normalizeChatCompletionsUrl,
  resolveModelAdapterFromEnv,
  type GatewayFetch,
} from "../src/index.js";
import { parseCliArgs } from "../src/live-smoke.js";

function makeCtx(overrides: Partial<HarnessTurnContext> = {}): HarnessTurnContext {
  return {
    traceId: "trace-gw-001",
    sessionId: "sess-gw-001",
    tenantId: "tenant-credits",
    turn: 1,
    messages: [],
    tokensUsed: 0,
    estimatedCostUsd: 0,
    metadata: {},
    ...overrides,
  };
}

function makeHeaders(map: Record<string, string>) {
  const lower = new Map(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (name: string) => lower.get(name.toLowerCase()) ?? null };
}

describe("Variant 10: Gateway, Credit Lanes & AgentCore Adapters", () => {
  it("LiteLLM adapter sends tools + observability metadata, normalizes /v1, parses tool_calls and cost header", async () => {
    assert.equal(normalizeChatCompletionsUrl("http://localhost:4000"), "http://localhost:4000/v1/chat/completions");
    assert.equal(normalizeChatCompletionsUrl("http://localhost:4000/"), "http://localhost:4000/v1/chat/completions");
    assert.equal(normalizeChatCompletionsUrl("http://localhost:4000/v1"), "http://localhost:4000/v1/chat/completions");
    assert.equal(normalizeChatCompletionsUrl("https://openrouter.ai/api/v1/"), "https://openrouter.ai/api/v1/chat/completions");

    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const fetchImpl: GatewayFetch = async (url, init) => {
      capturedUrl = url;
      capturedHeaders = init?.headers ?? {};
      capturedBody = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
      return {
        ok: true,
        status: 200,
        headers: makeHeaders({ "x-litellm-response-cost": "0.00425" }),
        json: async () => ({
          choices: [
            {
              message: {
                content: "Running lookup",
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: { name: "lookup_ticket", arguments: '{"id":"INC-42"}' },
                  },
                  {
                    id: "call_2",
                    type: "function",
                    function: { name: "raw_arg_tool", arguments: "{not-json" },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 25 },
        }),
        text: async () => "",
      };
    };

    const adapter = createLiteLLMModelAdapter({
      baseUrl: "http://litellm.internal:4000/v1",
      model: "gpt-4o-mini",
      apiKey: "fake-litellm-key",
      tags: ["work", "bridge"],
      temperature: 0.2,
      maxTokens: 512,
      tools: [
        {
          name: "lookup_ticket",
          description: "Fetch ticket details",
          parameters: { type: "object", properties: { id: { type: "string" } } },
        },
      ],
      fetchImpl,
    });

    const out = await adapter([{ role: "user", content: "Check INC-42" }], makeCtx());

    assert.equal(capturedUrl, "http://litellm.internal:4000/v1/chat/completions");
    assert.equal(capturedHeaders.Authorization, "Bearer fake-litellm-key");
    assert.match(capturedHeaders.traceparent ?? "", /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    assert.equal(
      capturedHeaders.traceparent,
      formatW3cTraceparent("trace-gw-001", "sess-gw-001:1:gpt-4o-mini"),
    );
    assert.deepEqual(capturedBody.metadata, {
      trace_id: "trace-gw-001",
      session_id: "sess-gw-001",
      tenant_id: "tenant-credits",
      tags: ["work", "bridge"],
    });
    assert.equal((capturedBody.tools as unknown[]).length, 1);
    assert.equal(capturedBody.temperature, 0.2);
    assert.equal(capturedBody.max_tokens, 512);

    assert.equal(out.text, "Running lookup");
    assert.equal(out.tokensUsed, 125);
    assert.equal(out.estimatedCostUsd, 0.00425);
    assert.deepEqual(out.toolCalls, [
      { callId: "call_1", toolName: "lookup_ticket", args: { id: "INC-42" } },
      { callId: "call_2", toolName: "raw_arg_tool", args: { raw: "{not-json" } },
    ]);
  });

  it("OpenRouter and Colab adapters send provider headers, parse tool_calls, and extract usage.cost", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl: GatewayFetch = async (url, init) => {
      seen.push({ url, headers: init?.headers ?? {} });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: "ok",
                tool_calls: [
                  {
                    id: "tc-1",
                    function: { name: "ping", arguments: '{"check":true}' },
                  },
                ],
              },
            },
          ],
          usage: { total_tokens: 40, cost: 0.0012 },
        }),
        text: async () => "",
      };
    };

    const openRouter = createOpenRouterModelAdapter({
      apiKey: "or-key-test",
      model: "anthropic/claude-sonnet-4",
      referer: "https://example.test",
      title: "Bridge Test",
      fetchImpl,
    });
    const orOut = await openRouter([{ role: "user", content: "hi" }], makeCtx());
    assert.equal(orOut.estimatedCostUsd, 0.0012);
    assert.equal(orOut.tokensUsed, 40);
    assert.equal(orOut.toolCalls?.[0]?.toolName, "ping");
    assert.equal(seen[0]?.url, "https://openrouter.ai/api/v1/chat/completions");
    assert.equal(seen[0]?.headers["HTTP-Referer"], "https://example.test");
    assert.equal(seen[0]?.headers["X-Title"], "Bridge Test");

    const colab = createColabModelAdapter({
      baseUrl: "https://demo-tunnel.ngrok-free.app",
      model: "Qwen/Qwen2.5-Coder-7B-Instruct",
      apiKey: "colab-bearer",
      fetchImpl,
    });
    const colabOut = await colab([{ role: "user", content: "hi" }], makeCtx());
    assert.equal(colabOut.text, "ok");
    assert.equal(seen[1]?.url, "https://demo-tunnel.ngrok-free.app/v1/chat/completions");
    assert.equal(seen[1]?.headers["ngrok-skip-browser-warning"], "true");
    assert.equal(seen[1]?.headers.Authorization, "Bearer colab-bearer");
  });

  it("LiteLLM adapter lets callers override traceparent or disable propagation", async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    const fetchImpl: GatewayFetch = async (_url, init) => {
      seenHeaders.push(init?.headers ?? {});
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: "ok" } }], usage: { total_tokens: 1 } }),
        text: async () => "",
      };
    };

    const customHeader = createLiteLLMModelAdapter({
      baseUrl: "http://127.0.0.1:4000",
      model: "default",
      extraHeaders: { traceparent: "00-11111111111111111111111111111111-2222222222222222-01" },
      fetchImpl,
    });
    const disabled = createLiteLLMModelAdapter({
      baseUrl: "http://127.0.0.1:4000",
      model: "default",
      propagateTraceparent: false,
      fetchImpl,
    });

    await customHeader([{ role: "user", content: "hi" }], makeCtx());
    await disabled([{ role: "user", content: "hi" }], makeCtx());

    assert.equal(
      seenHeaders[0]?.traceparent,
      "00-11111111111111111111111111111111-2222222222222222-01",
    );
    assert.equal(seenHeaders[1]?.traceparent, undefined);
  });

  it("parseCliArgs skips standalone '--' separator so pnpm smoke keeps default or custom prompt", () => {
    const withDefault = parseCliArgs(["--", "--provider=litellm"]);
    assert.equal(withDefault.provider, "litellm");
    assert.equal(
      withDefault.prompt,
      "Reply in one concise sentence confirming the durable Pi bridge smoke run worked.",
    );

    const withPrompt = parseCliArgs(["--", "--provider=litellm", "hello", "world"]);
    assert.equal(withPrompt.provider, "litellm");
    assert.equal(withPrompt.prompt, "hello world");
  });

  it("resolveModelAdapterFromEnv supports explicit overrides and auto-detects all 5 credit lanes", () => {
    const fullEnv = {
      LITELLM_BASE_URL: "http://litellm:4000",
      LITELLM_API_KEY: "secret-litellm",
      OPENROUTER_API_KEY: "secret-openrouter",
      ANTHROPIC_API_KEY: "secret-anthropic",
      GEMINI_API_KEY: "secret-gemini",
      COLAB_API_BASE_URL: "https://colab.ngrok-free.app",
    };

    const auto = resolveModelAdapterFromEnv(fullEnv);
    assert.equal(auto?.provider, "litellm");
    assert.equal(JSON.stringify(auto).includes("secret-"), false);

    assert.equal(resolveModelAdapterFromEnv({ OPENROUTER_API_KEY: "k" })?.provider, "openrouter");
    assert.equal(resolveModelAdapterFromEnv({ ANTHROPIC_API_KEY: "k" })?.provider, "anthropic");
    assert.equal(resolveModelAdapterFromEnv({ GEMINI_API_KEY: "k" })?.provider, "gemini");
    assert.equal(resolveModelAdapterFromEnv({ COLAB_API_BASE_URL: "https://c.test" })?.provider, "colab");

    assert.equal(resolveModelAdapterFromEnv(fullEnv, { provider: "openrouter" })?.provider, "openrouter");
    assert.equal(resolveModelAdapterFromEnv(fullEnv, { provider: "anthropic" })?.provider, "anthropic");
    assert.equal(resolveModelAdapterFromEnv(fullEnv, { provider: "gemini" })?.provider, "gemini");
    assert.equal(resolveModelAdapterFromEnv(fullEnv, { provider: "colab" })?.provider, "colab");
    assert.equal(resolveModelAdapterFromEnv({ ...fullEnv, MODEL_PROVIDER: "gemini" })?.provider, "gemini");

    assert.equal(resolveModelAdapterFromEnv({}), null);
    assert.equal(resolveModelAdapterFromEnv({}, { provider: "openrouter" }), null);
  });

  it("AgentCore Gateway MCP adapter maps tools/list + tools/call into codemode & harness tools and surfaces RPC errors", async () => {
    const fetchImpl: GatewayFetch = async (_url, init) => {
      const body = JSON.parse(init?.body ?? "{}") as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (body.method === "tools/list") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "get_order",
                  description: "Fetch order by id",
                  inputSchema: { type: "object", properties: { orderId: { type: "string" } } },
                },
                {
                  name: "broken_tool",
                  description: "Always fails",
                },
              ],
            },
          }),
          text: async () => "",
        };
      }
      if (body.params?.name === "get_order") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ orderId: body.params?.arguments?.orderId, status: "shipped" }) }],
            },
          }),
          text: async () => "",
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32001, message: "tool unavailable" },
        }),
        text: async () => "",
      };
    };

    const gateway = createAgentCoreGatewayTools({
      gatewayUrl: "https://gateway.bedrock-agentcore.us-east-1.amazonaws.com/mcp",
      getAuthHeaders: async () => ({ Authorization: "Bearer sigv4-token" }),
      fetchImpl,
    });

    const bundle = await gateway.listTools();
    assert.equal(bundle.toolSpecs.length, 2);
    assert.equal(bundle.codemodeTools.length, 2);
    assert.ok(bundle.harnessTools.get_order);

    const harnessRes = await bundle.harnessTools.get_order!({ orderId: "ORD-9" }, makeCtx());
    assert.deepEqual(harnessRes, { orderId: "ORD-9", status: "shipped" });

    const cmRes = await bundle.codemodeTools[0]!.execute({ orderId: "ORD-10" }, {});
    assert.deepEqual(cmRes, { orderId: "ORD-10", status: "shipped" });

    await assert.rejects(
      () => bundle.codemodeTools[1]!.execute({}, {}),
      /AgentCore Gateway RPC error \(-32001\).*tool unavailable/,
    );
  });

  it("AgentCore Code Interpreter sandbox swaps cleanly into createCodemodeToolHandler (callback and HTTP modes)", async () => {
    // 1. Callback mode (drop-in for @aws-sdk/client-bedrock-agentcore InvokeCodeInterpreterCommand)
    const { toolHandler } = createCodemodeToolHandler({
      tools: [],
      createSandbox: () =>
        createAgentCoreCodeInterpreterSandbox({
          sessionId: "ac-sess-1",
          invokeCodeInterpreter: async (input) => {
            assert.equal(input.language, "javascript");
            assert.equal(input.sessionId, "ac-sess-1");
            return {
              stdout: "computed 42",
              result: { answer: 42 },
              exitCode: 0,
            };
          },
        }),
    });

    const okSummary = (await toolHandler({ code: "return 42;" }, makeCtx())) as Record<string, unknown>;
    assert.equal(okSummary.ok, true);
    assert.deepEqual(okSummary.value, { answer: 42 });
    assert.equal(okSummary.callCount, 1);
    assert.deepEqual(okSummary.output, [{ type: "text", text: "computed 42" }]);

    // 2. HTTP mode (non-zero exit code -> ok: false, error populated)
    let capturedAuth = "";
    const httpSandbox = createAgentCoreCodeInterpreterSandbox({
      endpointUrl: "https://agentcore-proxy.internal/execute",
      getAuthHeaders: () => ({ Authorization: "Bearer ac-token" }),
      fetchImpl: async (_url, init) => {
        capturedAuth = init?.headers?.Authorization ?? "";
        return {
          ok: true,
          status: 200,
          json: async () => ({
            stderr: "ReferenceError: x is not defined",
            exitCode: 1,
          }),
          text: async () => "",
        };
      },
    });

    const failResult = await httpSandbox.execute("return x;");
    assert.equal(capturedAuth, "Bearer ac-token");
    assert.equal(failResult.ok, false);
    assert.equal(failResult.error?.kind, "agentcore_execution_error");
    assert.match(failResult.error?.message ?? "", /ReferenceError/);
  });
});
