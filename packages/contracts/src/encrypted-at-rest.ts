import crypto from "node:crypto";
import type { CheckpointRecord, CheckpointStore } from "./index.js";

export interface EncryptedAtRestEnvelope {
  readonly version: 1;
  readonly algorithm: "aes-256-gcm";
  readonly keyId: string;
  readonly aad: string;
  readonly iv: string;
  readonly authTag: string;
  readonly ciphertext: string;
}

export interface AtRestKeyRing {
  readonly activeKeyId: string;
  readonly keys: Readonly<Record<string, string>>;
}

function resolveKeySecret(keyRing: AtRestKeyRing, keyId: string): string {
  const secret = keyRing.keys[keyId];
  if (typeof secret !== "string" || secret.trim().length < 16) {
    throw new Error(`at_rest_key_missing_or_weak:${keyId}`);
  }
  return secret;
}

function deriveEnvelopeKey(secret: string, keyId: string, aad: string): Buffer {
  return crypto
    .createHmac("sha256", secret)
    .update(`agent-durable-at-rest-v1:${keyId}:${aad}`, "utf8")
    .digest();
}

export function isEncryptedAtRestEnvelope(value: unknown): value is EncryptedAtRestEnvelope {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.version === 1 &&
    candidate.algorithm === "aes-256-gcm" &&
    typeof candidate.keyId === "string" &&
    typeof candidate.aad === "string" &&
    typeof candidate.iv === "string" &&
    typeof candidate.authTag === "string" &&
    typeof candidate.ciphertext === "string"
  );
}

/**
 * Seals any JSON-serializable payload with AES-256-GCM using a key derived from
 * (keyRing.activeKeyId, aad) and binds `aad` via GCM Additional Authenticated Data.
 */
export function sealPayloadAtRest(
  payload: unknown,
  aad: string,
  keyRing: AtRestKeyRing,
): EncryptedAtRestEnvelope {
  if (!aad || !aad.trim()) {
    throw new Error("at_rest_aad_required");
  }
  const keyId = keyRing.activeKeyId;
  const secret = resolveKeySecret(keyRing, keyId);
  const key = deriveEnvelopeKey(secret, keyId, aad);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const serialized = JSON.stringify(payload ?? null);
  const encrypted = Buffer.concat([cipher.update(serialized, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    version: 1,
    algorithm: "aes-256-gcm",
    keyId,
    aad,
    iv: iv.toString("base64"),
    authTag: authTag.toString("base64"),
    ciphertext: encrypted.toString("base64"),
  };
}

/**
 * Verifies version, algorithm, expected AAD, and GCM auth tag before decrypting.
 * Supports seamless key rotation by decrypting with `envelope.keyId`.
 */
export function openPayloadAtRest<T = unknown>(
  envelope: EncryptedAtRestEnvelope,
  expectedAad: string,
  keyRing: AtRestKeyRing,
): T {
  if (!isEncryptedAtRestEnvelope(envelope)) {
    throw new Error("at_rest_invalid_envelope");
  }
  if (envelope.aad !== expectedAad) {
    throw new Error("at_rest_aad_mismatch");
  }
  const secret = resolveKeySecret(keyRing, envelope.keyId);
  const key = deriveEnvelopeKey(secret, envelope.keyId, expectedAad);
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(envelope.iv, "base64"),
  );
  decipher.setAAD(Buffer.from(expectedAad, "utf8"));
  decipher.setAuthTag(Buffer.from(envelope.authTag, "base64"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, "base64")),
    decipher.final(),
  ]);
  return JSON.parse(decrypted.toString("utf8")) as T;
}

function checkpointAad(tenantId: string, sessionId: string, checkpointId: string): string {
  return `checkpoint:${tenantId}:${sessionId}:${checkpointId}`;
}

/**
 * Wraps any CheckpointStore so payloads are authenticated-encrypted at rest before
 * hitting DynamoDB, S3, SQLite, or in-memory backends.
 */
export class EncryptedCheckpointStore implements CheckpointStore {
  constructor(
    private readonly inner: CheckpointStore,
    private readonly keyRing: AtRestKeyRing,
  ) {}

  async put(record: CheckpointRecord, payload: Record<string, unknown>): Promise<CheckpointRecord> {
    const aad = checkpointAad(record.tenantId, record.sessionId, record.checkpointId);
    const envelope = sealPayloadAtRest(payload, aad, this.keyRing);
    return this.inner.put(record, { __encryptedAtRest: envelope });
  }

  async get(
    tenantId: string,
    sessionId: string,
    checkpointId?: string,
  ): Promise<{ record: CheckpointRecord; payload: Record<string, unknown> } | null> {
    const loaded = await this.inner.get(tenantId, sessionId, checkpointId);
    if (!loaded) return null;
    const envelope = loaded.payload.__encryptedAtRest;
    if (!isEncryptedAtRestEnvelope(envelope)) {
      throw new Error("at_rest_checkpoint_not_encrypted");
    }
    const aad = checkpointAad(tenantId, sessionId, loaded.record.checkpointId);
    const payload = openPayloadAtRest<Record<string, unknown>>(envelope, aad, this.keyRing);
    return { record: loaded.record, payload };
  }

  async listHistory(tenantId: string, sessionId: string, limit?: number): Promise<CheckpointRecord[]> {
    return this.inner.listHistory(tenantId, sessionId, limit);
  }
}
