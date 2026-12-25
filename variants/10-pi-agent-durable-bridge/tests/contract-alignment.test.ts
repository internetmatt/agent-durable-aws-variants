import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  openPayloadAtRest,
  type HarnessTurnContext,
  type ToolTrajectorySpan,
} from "@agent-durable/contracts";
import {
  EncryptedPiDurableStorage,
  InMemoryPiDurableStorage,
  createAgentCoreCodeInterpreterSandbox,
  createAgentCoreGatewayTools,
  createAgentCoreMemoryAdapter,
  createCodemodeToolHandler,
  createLiteLLMModelAdapter,
  createProjectoMemoryAdapter,
  createPublicGuideCodemodeHandler,
  normalizeChatCompletionsUrl,
} from "../src/index.js";

function makeCtx(): HarnessTurnContext {
  return {
    traceId: "trace-ca-1",
    sessionId: "sess-ca-1",
    tenantId: "tenant-ca",
    turn: 1,
    messages: [],
    tokensUsed: 0,
    estimatedCostUsd: 0,
    metadata: {},
  };
}

describe("Variant 10: Contract Alignment (URL hardening, zero-tool public-guide, v1 encryption)", () => {
  it("rejects embedded credentials, invalid schemes, traversal, and non-HTTPS private/public URLs", () => {
    // LiteLLM / gateway
    assert.throws(() => normalizeChatCompletionsUrl("https://user:pass@litellm.example.com"), /embedded_credentials_forbidden/);
    assert.throws(() => normalizeChatCompletionsUrl("ftp://litellm.example.com"), /disallowed_scheme/);
    assert.throws(() => normalizeChatCompletionsUrl("https://litellm.example.com/a%2fb"), /encoded_path_separator/);
    assert.throws(
      () => createLiteLLMModelAdapter({ baseUrl: "http://litellm.example.com", model: "m", visibility: "private" }),
      /https_required/,
    );
    assert.equal(normalizeChatCompletionsUrl("http://127.0.0.1:4000", { visibility: "local" }), "http://127.0.0.1:4000/v1/chat/completions");

    // AgentCore Gateway & Code Interpreter
    assert.throws(
      () => createAgentCoreGatewayTools({ gatewayUrl: "https://u:p@gateway.example.com/mcp" }),
      /embedded_credentials_forbidden/,
    );
    assert.throws(
      () => createAgentCoreGatewayTools({ gatewayUrl: "http://gateway.example.com/mcp", requireHttps: true }),
      /https_required/,
    );
    assert.throws(
      () => createAgentCoreCodeInterpreterSandbox({ endpointUrl: "https://interp.example.com/a/../b" }),
      /path_traversal_forbidden/,
    );

    // Memory adapters
    assert.throws(
      () => createProjectoMemoryAdapter({ baseUrl: "javascript:alert(1)" }),
      /disallowed_scheme/,
    );
    assert.throws(
      () => createAgentCoreMemoryAdapter({ endpointUrl: "http://mem.example.com", requireHttps: true }),
      /https_required/,
    );
  });

  it("enforces zero-tool public-guide wall without invoking createSandbox or any tool", async () => {
    let sandboxCalled = false;
    let toolCalled = false;
    const spans: ToolTrajectorySpan[] = [];

    const { toolHandler, getTrajectory } = createCodemodeToolHandler({
      publicGuide: true,
      tools: [
        {
          name: "secret_read",
          execute: async () => {
            toolCalled = true;
            return { secret: "should-never-run" };
          },
        },
      ],
      hooks: [
        {
          name: "spy",
          afterTool: (_ctx, span) => {
            spans.push(span);
          },
        },
      ],
      createSandbox: () => {
        sandboxCalled = true;
        throw new Error("should not be called");
      },
    });

    const summary = (await toolHandler({ code: "await tools.secret_read({});" }, makeCtx())) as Record<
      string,
      unknown
    >;
    assert.equal(sandboxCalled, false);
    assert.equal(toolCalled, false);
    assert.equal(summary.ok, false);
    assert.equal((summary.error as { kind?: string }).kind, "public_guide_zero_tool_wall");
    assert.equal(spans.length, 1);
    assert.equal(spans[0]?.status, "blocked");
    assert.equal(getTrajectory().length, 1);

    // Convenience constructor behaves identically
    const guide = createPublicGuideCodemodeHandler({ toolName: "public_execute" });
    const guideRes = (await guide.toolHandler({ code: "return 1;" }, makeCtx())) as Record<string, unknown>;
    assert.equal(guideRes.ok, false);
    assert.equal((guideRes.error as { kind?: string }).kind, "public_guide_zero_tool_wall");
  });

  it("EncryptedPiDurableStorage stores standard agent-durable-at-rest-v1 envelopes decryptable by openPayloadAtRest", async () => {
    const inner = new InMemoryPiDurableStorage();
    const keyRing = { activeKeyId: "k1", keys: { k1: "test-key-material-for-v1-compat-0001" } };
    const encrypted = new EncryptedPiDurableStorage(inner, keyRing, "tenant-v1");

    await encrypted.append("sess-v1", {
      id: "entry-v1",
      kind: "step",
      name: "model-iter-1",
      payload: { answer: "v1-ok" },
      committedAt: "2026-12-24T00:00:00Z",
    });

    const rawEntries = inner.list("sess-v1");
    assert.equal(rawEntries.length, 1);
    const envelope = (rawEntries[0]!.payload as { __encryptedAtRest: unknown }).__encryptedAtRest;
    const directDecrypted = openPayloadAtRest<{ answer: string }>(
      envelope as Parameters<typeof openPayloadAtRest>[0],
      "pi-durable:tenant-v1:sess-v1:entry-v1",
      keyRing,
    );
    assert.deepEqual(directDecrypted, { answer: "v1-ok" });

    const listed = await encrypted.list("sess-v1");
    assert.deepEqual(listed[0]?.payload, { answer: "v1-ok" });
  });
});
