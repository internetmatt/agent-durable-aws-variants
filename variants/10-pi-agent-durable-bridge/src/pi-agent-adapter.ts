import crypto from "node:crypto";
import {
  sha256Hex,
  type ChatMessage,
  type HarnessHook,
  type HarnessTurnContext,
  type OtelCompatibleSpan,
  type ToolCallRequest,
  type ToolTrajectorySpan,
} from "@agent-durable/contracts";
import type { AgentHarness } from "@agent-durable/variant-01-strands-harness";

/**
 * Structural message shape matching `@earendil-works/pi-agent-core`'s `AgentMessage`.
 * Allows standard LLM messages (`user`, `assistant`, `toolResult`) plus custom UI-only
 * messages filtered out by `convertToLlm`.
 */
export interface PiAgentMessage {
  role: "user" | "assistant" | "toolResult" | "system" | (string & {});
  content: string | Array<{ type: string; text?: string; [key: string]: unknown }>;
  toolName?: string;
  custom?: Record<string, unknown>;
}

/**
 * Structural event union matching `@earendil-works/pi-agent-core`'s `AgentEvent` stream.
 */
export type PiAgentEvent =
  | { type: "agent_start" }
  | { type: "turn_start"; turn?: number }
  | { type: "message_start"; message: PiAgentMessage }
  | {
      type: "message_update";
      message?: PiAgentMessage;
      assistantMessageEvent?: { type: string; delta?: string };
    }
  | { type: "message_end"; message: PiAgentMessage }
  | {
      type: "tool_execution_start";
      toolCallId: string;
      toolName: string;
      args?: Record<string, unknown>;
    }
  | {
      type: "tool_execution_end";
      toolCallId: string;
      toolName: string;
      result?: unknown;
      isError?: boolean;
    }
  | { type: "turn_end"; message?: PiAgentMessage; toolResults?: PiAgentMessage[] }
  | { type: "agent_end"; messages: PiAgentMessage[] };

export interface PiAgentState {
  systemPrompt?: string;
  messages: PiAgentMessage[];
}

/**
 * Minimal structural interface matching `@earendil-works/pi-agent-core`'s `Agent`.
 */
export interface PiAgentLike {
  readonly state: PiAgentState;
  subscribe(listener: (event: PiAgentEvent) => void): () => void;
  prompt(input: string): Promise<void>;
}

export interface TranslatePiMessagesOptions {
  /** Optional pruning / external-context injection pass (mirrors pi-agent-core `transformContext`). */
  transformContext?: (messages: PiAgentMessage[]) => PiAgentMessage[];
  /** Optional custom converter filtering UI-only messages into LLM messages (mirrors `convertToLlm`). */
  convertToLlm?: (messages: PiAgentMessage[]) => PiAgentMessage[];
}

function extractTextContent(content: PiAgentMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

function defaultConvertToLlm(messages: PiAgentMessage[]): PiAgentMessage[] {
  return messages.filter(
    (msg) =>
      msg.role === "user" ||
      msg.role === "assistant" ||
      msg.role === "toolResult" ||
      msg.role === "system",
  );
}

/**
 * Translates Pi `AgentMessage[]` through `transformContext -> convertToLlm -> ChatMessage[]`.
 * Non-LLM UI-only messages (e.g. `role: "ui_card"`) are filtered out by default.
 */
export function translatePiMessagesToChatMessages(
  messages: PiAgentMessage[],
  options: TranslatePiMessagesOptions = {},
): ChatMessage[] {
  const transformed = options.transformContext ? options.transformContext(messages) : messages;
  const converted = (options.convertToLlm ?? defaultConvertToLlm)(transformed);

  return converted.map((msg) => {
    const role: ChatMessage["role"] =
      msg.role === "toolResult"
        ? "tool"
        : msg.role === "assistant"
          ? "assistant"
          : msg.role === "system"
            ? "system"
            : "user";
    const chatMessage: ChatMessage = {
      role,
      content: extractTextContent(msg.content),
    };
    if (msg.toolName) {
      chatMessage.toolName = msg.toolName;
    }
    return chatMessage;
  });
}

export interface PiAgentEventBridge {
  /** Listener to pass to `piAgent.subscribe(bridge.listener)`. */
  listener(event: PiAgentEvent): Promise<void>;
  /** Ordered tool trajectory spans recorded across the session. */
  getTrajectory(): ToolTrajectorySpan[];
  /** OTel-compatible spans emitted for model turns and tool executions. */
  getSpans(): OtelCompatibleSpan[];
}

/**
 * Subscribes to a `PiAgentLike` event stream and bridges events to `@agent-durable/contracts`
 * `HarnessHook` callbacks, ordered `ToolTrajectorySpan[]`, and `OtelCompatibleSpan[]`.
 */
export function createPiAgentEventBridge(
  ctx: HarnessTurnContext,
  hooks: HarnessHook[] = [],
  options: { nowMs?: () => number } = {},
): PiAgentEventBridge {
  const nowMs = options.nowMs ?? (() => Date.now());
  const trajectory: ToolTrajectorySpan[] = [];
  const spans: OtelCompatibleSpan[] = [];
  const inflightTools = new Map<
    string,
    { toolName: string; args: Record<string, unknown>; startMs: number; spanId: string }
  >();
  let activeModelStartMs: number | undefined;
  let activeModelSpanId: string | undefined;

  const listener = async (event: PiAgentEvent): Promise<void> => {
    switch (event.type) {
      case "message_start": {
        if (event.message.role === "assistant") {
          activeModelStartMs = nowMs();
          activeModelSpanId = crypto.randomUUID().slice(0, 16);
          for (const hook of hooks) {
            await hook.beforeModel?.(ctx);
          }
        }
        break;
      }
      case "message_end": {
        if (event.message.role === "assistant") {
          const text = extractTextContent(event.message.content);
          const endMs = nowMs();
          const startMs = activeModelStartMs ?? endMs;
          spans.push({
            traceId: ctx.traceId,
            spanId: activeModelSpanId ?? crypto.randomUUID().slice(0, 16),
            name: "pi.model.turn",
            kind: "client",
            startTimeUnixMs: startMs,
            endTimeUnixMs: endMs,
            status: "ok",
            attributes: {
              "gen_ai.system": "pi-agent-core",
              "session.id": ctx.sessionId,
              "output.digest": sha256Hex(text).slice(0, 16),
            },
          });
          activeModelStartMs = undefined;
          activeModelSpanId = undefined;
          for (const hook of hooks) {
            await hook.afterModel?.(ctx, text);
          }
        }
        break;
      }
      case "tool_execution_start": {
        const req: ToolCallRequest = {
          callId: event.toolCallId,
          toolName: event.toolName,
          args: event.args ?? {},
        };
        inflightTools.set(event.toolCallId, {
          toolName: event.toolName,
          args: req.args,
          startMs: nowMs(),
          spanId: crypto.randomUUID().slice(0, 16),
        });
        for (const hook of hooks) {
          await hook.beforeTool?.(ctx, req);
        }
        break;
      }
      case "tool_execution_end": {
        const started = inflightTools.get(event.toolCallId);
        inflightTools.delete(event.toolCallId);
        const endMs = nowMs();
        const startMs = started?.startMs ?? endMs;
        const durationMs = Math.max(0, endMs - startMs);
        const status: ToolTrajectorySpan["status"] = event.isError ? "error" : "ok";
        const span: ToolTrajectorySpan = {
          index: trajectory.length,
          callId: event.toolCallId,
          toolName: event.toolName,
          status,
          durationMs,
          inputDigest: sha256Hex(started?.args ?? {}).slice(0, 16),
          outputDigest: sha256Hex(event.result ?? null).slice(0, 16),
        };
        trajectory.push(span);
        spans.push({
          traceId: ctx.traceId,
          spanId: started?.spanId ?? crypto.randomUUID().slice(0, 16),
          name: `pi.tool.${event.toolName}`,
          kind: "internal",
          startTimeUnixMs: startMs,
          endTimeUnixMs: endMs,
          status: event.isError ? "error" : "ok",
          attributes: {
            "tool.name": event.toolName,
            "tool.call_id": event.toolCallId,
            "input.digest": span.inputDigest,
            "output.digest": span.outputDigest,
          },
        });
        for (const hook of hooks) {
          await hook.afterTool?.(ctx, span);
        }
        break;
      }
      case "turn_end": {
        for (const hook of hooks) {
          await hook.onTurnComplete?.(ctx, [...trajectory]);
        }
        break;
      }
      default:
        break;
    }
  };

  return {
    listener,
    getTrajectory: () => [...trajectory],
    getSpans: () => [...spans],
  };
}

/**
 * Wraps a Strands-aligned `AgentHarness` (variant 01) behind the `PiAgentLike` interface so
 * local Pi consumers and AWS Strands consumers can swap runtimes without changing callers.
 */
export function wrapHarnessAsPiAgent(
  harness: AgentHarness,
  ctx: HarnessTurnContext,
  options: { systemPrompt?: string } = {},
): PiAgentLike {
  const listeners = new Set<(event: PiAgentEvent) => void>();
  const state: PiAgentState = {
    systemPrompt: options.systemPrompt,
    messages: [],
  };

  const emit = (event: PiAgentEvent): void => {
    for (const listener of listeners) {
      listener(event);
    }
  };

  return {
    state,
    subscribe(listener: (event: PiAgentEvent) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async prompt(input: string): Promise<void> {
      const userMessage: PiAgentMessage = { role: "user", content: input };
      state.messages.push(userMessage);
      emit({ type: "agent_start" });
      emit({ type: "turn_start", turn: ctx.turn });
      emit({ type: "message_start", message: userMessage });
      emit({ type: "message_end", message: userMessage });

      const result = await harness.runTurn(ctx, input);

      for (const span of result.trajectory) {
        emit({
          type: "tool_execution_start",
          toolCallId: span.callId,
          toolName: span.toolName,
        });
        emit({
          type: "tool_execution_end",
          toolCallId: span.callId,
          toolName: span.toolName,
          isError: span.status !== "ok",
          result: { status: span.status, outputDigest: span.outputDigest },
        });
      }

      const assistantMessage: PiAgentMessage = {
        role: "assistant",
        content:
          result.status === "completed"
            ? result.output
            : result.status === "blocked"
              ? `[blocked] ${result.blockedReason ?? "denied by intervention"}`
              : `[awaiting_approval] ${result.pendingApproval?.prompt ?? "approval required"}`,
      };
      state.messages.push(assistantMessage);

      emit({ type: "message_start", message: assistantMessage });
      emit({
        type: "message_update",
        message: assistantMessage,
        assistantMessageEvent: {
          type: "text_delta",
          delta: typeof assistantMessage.content === "string" ? assistantMessage.content : "",
        },
      });
      emit({ type: "message_end", message: assistantMessage });
      emit({ type: "turn_end", message: assistantMessage, toolResults: [] });
      emit({ type: "agent_end", messages: [...state.messages] });
    },
  };
}
