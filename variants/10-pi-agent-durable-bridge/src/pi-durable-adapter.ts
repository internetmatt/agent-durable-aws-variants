import crypto from "node:crypto";
import {
  DEFAULT_INLINE_CHECKPOINT_BYTES,
  sha256Hex,
  type CallbackWaitOptions,
  type CheckpointRecord,
  type CheckpointStore,
  type DurableStepRunner,
} from "@agent-durable/contracts";
import { ExecutionSuspendedError } from "@agent-durable/variant-02-lambda-durable-loop";

/**
 * Append-only durable log entry mirroring `@earendil-works/pi-durable`'s committed entries.
 */
export interface PiDurableEntry {
  id: string;
  kind: "input" | "step" | "callback_wait" | "callback_result" | "assistant";
  name: string;
  payload: unknown;
  committedAt: string;
}

/**
 * Minimal structural storage interface matching `@earendil-works/pi-durable` storage adapters.
 */
export interface PiDurableStorageLike {
  append(sessionId: string, entry: PiDurableEntry): Promise<void> | void;
  list(sessionId: string): Promise<PiDurableEntry[]> | PiDurableEntry[];
}

export interface PiDurableSubmissionLike<T> {
  readonly id: string;
  wait(): Promise<
    | { status: "done"; value: T }
    | { status: "suspended"; callbackId: string }
    | { status: "unanswered"; reason: string }
  >;
}

/**
 * Deterministic in-memory append-only commit log matching `pi-durable`'s write-ahead semantics.
 */
export class InMemoryPiDurableStorage implements PiDurableStorageLike {
  private readonly logs = new Map<string, PiDurableEntry[]>();

  append(sessionId: string, entry: PiDurableEntry): void {
    const existing = this.logs.get(sessionId) ?? [];
    existing.push(structuredClone(entry));
    this.logs.set(sessionId, existing);
  }

  list(sessionId: string): PiDurableEntry[] {
    const existing = this.logs.get(sessionId) ?? [];
    return existing.map((entry) => structuredClone(entry));
  }
}

export type PiDurableInvokeResult<TResult> =
  | { status: "completed"; result: TResult }
  | { status: "suspended"; kind: "callback" | "wait"; operationName: string; callbackId?: string };

/**
 * Replay runner implementing `@agent-durable/contracts`'s `DurableStepRunner` over any
 * `PiDurableStorageLike` append-only log.
 *
 * Parity with AWS Lambda Durable Functions (`variants/02-lambda-durable-loop`):
 * - Every `step()` commits write-ahead before returning; on crash/restart replay it returns the
 *   committed value without re-executing `fn()`.
 * - `waitForCallback()` commits a `callback_wait` entry, invokes `submitter(callbackId)` once,
 *   and throws `ExecutionSuspendedError` until `deliverCallback()` commits `callback_result`.
 */
export class PiDurableReplayRunner {
  constructor(
    private readonly storage: PiDurableStorageLike,
    private readonly nowIso: () => string = () => new Date().toISOString(),
  ) {}

  async deliverCallback(sessionId: string, callbackId: string, payload: unknown): Promise<void> {
    const entries = await this.storage.list(sessionId);
    const waitEntry = entries.find(
      (entry) =>
        entry.kind === "callback_wait" &&
        typeof entry.payload === "object" &&
        entry.payload !== null &&
        (entry.payload as { callbackId?: string }).callbackId === callbackId,
    );
    if (!waitEntry) {
      throw new Error(`Unknown callbackId "${callbackId}" for session "${sessionId}"`);
    }
    await this.storage.append(sessionId, {
      id: `cbres-${crypto.randomUUID().slice(0, 8)}`,
      kind: "callback_result",
      name: waitEntry.name,
      payload: { callbackId, ok: true, value: payload },
      committedAt: this.nowIso(),
    });
  }

  async deliverCallbackFailure(
    sessionId: string,
    callbackId: string,
    errorMessage: string,
  ): Promise<void> {
    const entries = await this.storage.list(sessionId);
    const waitEntry = entries.find(
      (entry) =>
        entry.kind === "callback_wait" &&
        typeof entry.payload === "object" &&
        entry.payload !== null &&
        (entry.payload as { callbackId?: string }).callbackId === callbackId,
    );
    if (!waitEntry) {
      throw new Error(`Unknown callbackId "${callbackId}" for session "${sessionId}"`);
    }
    await this.storage.append(sessionId, {
      id: `cbres-${crypto.randomUUID().slice(0, 8)}`,
      kind: "callback_result",
      name: waitEntry.name,
      payload: { callbackId, ok: false, error: errorMessage },
      committedAt: this.nowIso(),
    });
  }

  async invoke<TEvent, TResult>(
    sessionId: string,
    handler: (event: TEvent, ctx: DurableStepRunner) => Promise<TResult>,
    event: TEvent,
  ): Promise<PiDurableInvokeResult<TResult>> {
    const runner: DurableStepRunner = {
      step: async <T>(name: string, fn: () => Promise<T> | T): Promise<T> => {
        const entries = await this.storage.list(sessionId);
        const existing = entries.find((entry) => entry.kind === "step" && entry.name === name);
        if (existing) {
          return existing.payload as T;
        }
        const value = await fn();
        await this.storage.append(sessionId, {
          id: `step-${crypto.randomUUID().slice(0, 8)}`,
          kind: "step",
          name,
          payload: value,
          committedAt: this.nowIso(),
        });
        return value;
      },

      wait: async (name: string, durationMs: number): Promise<void> => {
        const entries = await this.storage.list(sessionId);
        const waitKey = `wait:${name}`;
        const existing = entries.find((entry) => entry.kind === "step" && entry.name === waitKey);
        if (existing) {
          return;
        }
        await this.storage.append(sessionId, {
          id: `wait-${crypto.randomUUID().slice(0, 8)}`,
          kind: "step",
          name: waitKey,
          payload: { durationMs, completed: true },
          committedAt: this.nowIso(),
        });
      },

      waitForCallback: async <T>(
        name: string,
        submitter: (callbackId: string) => Promise<void> | void,
        _options?: CallbackWaitOptions,
      ): Promise<T> => {
        const entries = await this.storage.list(sessionId);
        const waitEntry = entries.find(
          (entry) => entry.kind === "callback_wait" && entry.name === name,
        );
        if (!waitEntry) {
          const callbackId = `pi-cb-${crypto.randomUUID().slice(0, 12)}`;
          await this.storage.append(sessionId, {
            id: `cbwait-${crypto.randomUUID().slice(0, 8)}`,
            kind: "callback_wait",
            name,
            payload: { callbackId },
            committedAt: this.nowIso(),
          });
          await submitter(callbackId);
          throw new ExecutionSuspendedError("callback", name, callbackId);
        }

        const callbackId = (waitEntry.payload as { callbackId: string }).callbackId;
        const resultEntry = entries.find(
          (entry) =>
            entry.kind === "callback_result" &&
            typeof entry.payload === "object" &&
            entry.payload !== null &&
            (entry.payload as { callbackId?: string }).callbackId === callbackId,
        );
        if (!resultEntry) {
          throw new ExecutionSuspendedError("callback", name, callbackId);
        }

        const resultPayload = resultEntry.payload as {
          callbackId: string;
          ok: boolean;
          value?: T;
          error?: string;
        };
        if (!resultPayload.ok) {
          throw new Error(resultPayload.error ?? `Callback "${name}" failed`);
        }
        return resultPayload.value as T;
      },
    };

    try {
      const result = await handler(event, runner);
      await this.storage.append(sessionId, {
        id: `asst-${crypto.randomUUID().slice(0, 8)}`,
        kind: "assistant",
        name: "invoke-result",
        payload: result,
        committedAt: this.nowIso(),
      });
      return { status: "completed", result };
    } catch (error) {
      if (error instanceof ExecutionSuspendedError) {
        return {
          status: "suspended",
          kind: error.kind,
          operationName: error.operationName,
          callbackId: error.callbackId,
        };
      }
      throw error;
    }
  }

  /**
   * Adapts a durable invocation into a `pi-durable`-style `PiDurableSubmissionLike<TResult>`.
   */
  async submit<TEvent, TResult>(
    sessionId: string,
    handler: (event: TEvent, ctx: DurableStepRunner) => Promise<TResult>,
    event: TEvent,
  ): Promise<PiDurableSubmissionLike<TResult>> {
    const id = `sub-${crypto.randomUUID().slice(0, 8)}`;
    await this.storage.append(sessionId, {
      id,
      kind: "input",
      name: "submission",
      payload: event,
      committedAt: this.nowIso(),
    });

    return {
      id,
      wait: async () => {
        try {
          const outcome = await this.invoke(sessionId, handler, event);
          if (outcome.status === "completed") {
            return { status: "done", value: outcome.result };
          }
          return { status: "suspended", callbackId: outcome.callbackId ?? "" };
        } catch (error) {
          return {
            status: "unanswered",
            reason: error instanceof Error ? error.message : String(error),
          };
        }
      },
    };
  }
}

interface StoredCheckpointEnvelope {
  record: CheckpointRecord;
  payload?: Record<string, unknown>;
}

/**
 * Implements `@agent-durable/contracts`'s `CheckpointStore` over any `PiDurableStorageLike`.
 * Enforces `DEFAULT_INLINE_CHECKPOINT_BYTES` (350 KB): payloads exceeding the limit emit
 * `blobOffload` metadata instead of storing the raw payload inline.
 */
export class PiDurableCheckpointStore implements CheckpointStore {
  constructor(
    private readonly storage: PiDurableStorageLike,
    private readonly options: {
      inlineByteLimit?: number;
      blobUriPrefix?: string;
    } = {},
  ) {}

  private sessionKey(tenantId: string, sessionId: string): string {
    return `${tenantId}:${sessionId}:checkpoints`;
  }

  async put(
    record: CheckpointRecord,
    payload: Record<string, unknown>,
  ): Promise<CheckpointRecord> {
    const limit = this.options.inlineByteLimit ?? DEFAULT_INLINE_CHECKPOINT_BYTES;
    const serialized = JSON.stringify(payload);
    const bytes = Buffer.byteLength(serialized, "utf8");
    let prefix = (this.options.blobUriPrefix ?? "pi-durable://blobs").trim();
    while (prefix.endsWith("/")) {
      prefix = prefix.slice(0, -1);
    }

    let storedRecord: CheckpointRecord;
    let envelopePayload: Record<string, unknown> | undefined;

    if (bytes > limit) {
      const digest = sha256Hex(serialized);
      storedRecord = {
        ...record,
        inlinePayload: undefined,
        blobOffload: {
          uri: `${prefix}/${encodeURIComponent(record.tenantId)}/${encodeURIComponent(record.sessionId)}/${digest}.json.gz`,
          encoding: "gzip+json",
          sha256: digest,
          uncompressedBytes: bytes,
        },
      };
      envelopePayload = undefined;
    } else {
      storedRecord = {
        ...record,
        inlinePayload: structuredClone(payload),
        blobOffload: undefined,
      };
      envelopePayload = structuredClone(payload);
    }

    const envelope: StoredCheckpointEnvelope = {
      record: storedRecord,
      payload: envelopePayload,
    };
    await this.storage.append(this.sessionKey(record.tenantId, record.sessionId), {
      id: record.checkpointId,
      kind: "step",
      name: `checkpoint:${record.checkpointId}`,
      payload: envelope,
      committedAt: record.createdAt,
    });
    return storedRecord;
  }

  async get(
    tenantId: string,
    sessionId: string,
    checkpointId?: string,
  ): Promise<{ record: CheckpointRecord; payload: Record<string, unknown> } | null> {
    const entries = await this.storage.list(this.sessionKey(tenantId, sessionId));
    const checkpointEntries = entries.filter((entry) => entry.name.startsWith("checkpoint:"));
    if (checkpointEntries.length === 0) {
      return null;
    }
    const target = checkpointId
      ? [...checkpointEntries].reverse().find((entry) => entry.id === checkpointId)
      : checkpointEntries[checkpointEntries.length - 1];
    if (!target) {
      return null;
    }
    const envelope = target.payload as StoredCheckpointEnvelope;
    return {
      record: envelope.record,
      payload: envelope.payload ?? envelope.record.inlinePayload ?? {},
    };
  }

  async listHistory(
    tenantId: string,
    sessionId: string,
    limit = 20,
  ): Promise<CheckpointRecord[]> {
    const entries = await this.storage.list(this.sessionKey(tenantId, sessionId));
    const records = entries
      .filter((entry) => entry.name.startsWith("checkpoint:"))
      .map((entry) => (entry.payload as StoredCheckpointEnvelope).record);
    return records.slice(-limit).reverse();
  }
}
