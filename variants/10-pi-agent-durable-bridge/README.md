# Variant 10: Pi ↔ `@agent-durable/contracts` ↔ AWS Translation Layer

Zero-external-dependency TypeScript translation layer connecting **Pi primitives** (`@earendil-works/pi-agent-core`, `@earendil-works/pi-durable`, `@earendil-works/pi-codemode`), **your existing credit/gateway lanes** (OpenRouter, LiteLLM, Anthropic Claude, Google AI Studio, Colab), and **AWS Bedrock AgentCore / Strands / Lambda Durable Functions**.

## 1-to-1 Translation Table

| Seam | Pi / Credit Primitive | Bridge Export | `@agent-durable/contracts` | AWS Equivalent |
| :--- | :--- | :--- | :--- | :--- |
| **Loop** | `@earendil-works/pi-agent-core` (`Agent`, `AgentMessage`, `AgentEvent`) | `translatePiMessagesToChatMessages`, `createPiAgentEventBridge`, `wrapHarnessAsPiAgent` | `ChatMessage`, `HarnessHook`, `ToolTrajectorySpan`, `OtelCompatibleSpan` | Strands Agents SDK (`variants/01`) / Bedrock AgentCore Runtime |
| **Durability** | `@earendil-works/pi-durable` (`PiDurableEntry`, `PiDurableStorageLike`, `PiDurableSubmissionLike`) | `InMemoryPiDurableStorage`, `PiDurableReplayRunner`, `PiDurableCheckpointStore` | `DurableStepRunner`, `CheckpointStore` | AWS Lambda Durable Functions (`variants/02`, `variants/07`) / DynamoDB+S3 (`variants/03`) |
| **CodeMode** | `@earendil-works/pi-codemode` (`CodemodeSandbox`, `RemoteCodemodeSandbox`) | `createCodemodeToolHandler` | `HarnessHook`, `HarnessIntervention`, `ToolTrajectorySpan` | Bedrock AgentCore Code Interpreter / Lambda MicroVM |
| **Model Gateways** | LiteLLM Proxy, OpenRouter, Anthropic Claude, Google AI Studio, Colab vLLM/Ollama | `createLiteLLMModelAdapter`, `createOpenRouterModelAdapter`, `createColabModelAdapter`, `resolveModelAdapterFromEnv` | `ModelAdapter`, `ToolCallRequest`, `tokensUsed`, `estimatedCostUsd` | Bedrock Converse / AgentCore Model Gateway |
| **AgentCore Tools & Sandbox** | MCP HTTP tools + Code Interpreter | `createAgentCoreGatewayTools`, `createAgentCoreCodeInterpreterSandbox` | `ToolHandler`, `PiCodemodeTool`, `PiCodemodeSandboxLike` | Bedrock AgentCore Gateway (MCP) + Code Interpreter |

## Live Smoke Commands (Zero AWS Cost)

Test the full durable workflow against any credit lane you already have:

```bash
# OpenRouter
OPENROUTER_API_KEY=... pnpm --filter @agent-durable/variant-10-pi-agent-durable-bridge smoke -- --provider=openrouter

# Anthropic Claude
ANTHROPIC_API_KEY=... pnpm --filter @agent-durable/variant-10-pi-agent-durable-bridge smoke -- --provider=anthropic

# Google AI Studio (Gemini)
GEMINI_API_KEY=... pnpm --filter @agent-durable/variant-10-pi-agent-durable-bridge smoke -- --provider=gemini

# LiteLLM Proxy (supports tool_calls, metadata, x-litellm-response-cost)
LITELLM_BASE_URL=http://localhost:4000 LITELLM_API_KEY=... LITELLM_MODEL=gpt-4o-mini \
  pnpm --filter @agent-durable/variant-10-pi-agent-durable-bridge smoke -- --provider=litellm

# Colab GPU tunnel (vLLM / Ollama / llama.cpp behind ngrok or Cloudflare Tunnel)
COLAB_API_BASE_URL=https://xxxx.ngrok-free.app COLAB_MODEL=Qwen/Qwen2.5-Coder-7B-Instruct \
  pnpm --filter @agent-durable/variant-10-pi-agent-durable-bridge smoke -- --provider=colab
```

Without `--provider=...`, `resolveModelAdapterFromEnv` auto-detects in order:
`LITELLM_BASE_URL` → `OPENROUTER_API_KEY` → `ANTHROPIC_API_KEY` → `GEMINI_API_KEY` → `COLAB_API_BASE_URL`.

## AgentCore Swap Pattern

```ts
import {
  createAgentCoreCodeInterpreterSandbox,
  createAgentCoreGatewayTools,
  createCodemodeToolHandler,
} from "@agent-durable/variant-10-pi-agent-durable-bridge";

const gateway = createAgentCoreGatewayTools({ gatewayUrl: process.env.AGENTCORE_GATEWAY_URL! });
const { codemodeTools } = await gateway.listTools();

const { toolHandler } = createCodemodeToolHandler({
  tools: codemodeTools,
  createSandbox: () =>
    createAgentCoreCodeInterpreterSandbox({
      endpointUrl: process.env.AGENTCORE_INTERPRETER_URL!,
    }),
});
```

## Verify

```bash
pnpm --filter @agent-durable/variant-10-pi-agent-durable-bridge test
```
