import crypto from "node:crypto";

// ─── 1. Ed25519 Signed Runtime Audit & Replay (ISO 42001 A.6.2.8) ────────────

export interface RuntimeAuditObservation {
  readonly revisionId: string;
  readonly source: string;
  readonly endpoint: string;
  readonly body: string;
}

export interface SignedAuditEnvelope {
  readonly fields: RuntimeAuditObservation;
  readonly verifier: string;
  readonly signature: string;
}

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const AUDIT_DOMAIN_PREFIX = "agent-durable-audit-ed25519-v1\0";

function deriveEd25519PrivateKey(secretSeed: string): crypto.KeyObject {
  if (!secretSeed || secretSeed.trim().length < 16) {
    throw new Error("Audit signing seed must be at least 16 characters.");
  }
  // Domain-separated derivation: possessing sha256(secretSeed) alone cannot forge signatures.
  const seed = crypto
    .createHash("sha256")
    .update(AUDIT_DOMAIN_PREFIX)
    .update(secretSeed)
    .digest();
  return crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
}

function canonicalAuditPayload(fields: RuntimeAuditObservation): Buffer {
  return Buffer.from(
    JSON.stringify([
      "agent-durable-audit-v1",
      fields.revisionId,
      fields.source,
      fields.endpoint,
      fields.body,
    ]),
    "utf8",
  );
}

export function createEd25519AuditSigner(secretSeed: string): {
  verifier: string;
  sign: (fields: RuntimeAuditObservation) => SignedAuditEnvelope;
} {
  const privateKey = deriveEd25519PrivateKey(secretSeed);
  const spkiDer = crypto.createPublicKey(privateKey).export({ format: "der", type: "spki" });
  const verifier = spkiDer.subarray(ED25519_SPKI_PREFIX.length).toString("base64url");

  return {
    verifier,
    sign: (fields: RuntimeAuditObservation): SignedAuditEnvelope => ({
      fields: {
        revisionId: fields.revisionId,
        source: fields.source,
        endpoint: fields.endpoint,
        body: fields.body,
      },
      verifier,
      signature: crypto.sign(null, canonicalAuditPayload(fields), privateKey).toString("base64url"),
    }),
  };
}

export function verifyEd25519AuditEnvelope(envelope: SignedAuditEnvelope): boolean {
  if (
    !/^[A-Za-z0-9_-]{43}$/.test(envelope.verifier) ||
    !/^[A-Za-z0-9_-]{86}$/.test(envelope.signature)
  ) {
    return false;
  }
  try {
    const rawPublic = Buffer.from(envelope.verifier, "base64url");
    const rawSignature = Buffer.from(envelope.signature, "base64url");
    if (
      rawPublic.length !== 32 ||
      rawSignature.length !== 64 ||
      rawPublic.toString("base64url") !== envelope.verifier ||
      rawSignature.toString("base64url") !== envelope.signature
    ) {
      return false;
    }
    const publicKey = crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, rawPublic]),
      format: "der",
      type: "spki",
    });
    return crypto.verify(null, canonicalAuditPayload(envelope.fields), publicKey, rawSignature);
  } catch {
    return false;
  }
}

// ─── 2. Zero-Credential-in-Sandbox CredentialBindingPolicy (ISO 42001 A.7) ───

export interface NetworkAllowRule {
  readonly host: string;
  readonly port: number;
  readonly pathPrefix: string;
}

export interface CredentialInjectionRule {
  readonly sourceId: string;
  readonly host: string;
  readonly port: number;
  readonly pathPrefix: string;
  readonly headerName: string;
  readonly placeholder: string;
  readonly scope: "binary" | "agent";
  readonly binaryPath?: string;
  readonly access: "read" | "read-write";
}

export interface CredentialBindingPolicy {
  readonly networkRules: readonly NetworkAllowRule[];
  readonly credentialInjectionRules: readonly CredentialInjectionRule[];
}

export interface SandboxCapabilities {
  readonly supportsPerBinaryRules: boolean;
}

export interface SandboxOutboundRequest {
  readonly host: string;
  readonly port: number;
  readonly path: string;
  readonly method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly binaryPath?: string;
  readonly headerValue?: string;
}

export function evaluateCredentialBinding(input: {
  sandboxCapabilities: SandboxCapabilities;
  binding: CredentialBindingPolicy;
  request: SandboxOutboundRequest;
}):
  | { allowed: true; injectCredential: false }
  | { allowed: true; injectCredential: true; sourceId: string; headerName: string }
  | { allowed: false; reason: "unenforceable_binary_scope" | "network_denied" | "read_only_violation" } {
  const { sandboxCapabilities, binding, request } = input;

  // Fail closed: reject unenforceable per-binary grants rather than widening to whole agent.
  for (const rule of binding.credentialInjectionRules) {
    if (rule.scope === "binary" && !sandboxCapabilities.supportsPerBinaryRules) {
      return { allowed: false, reason: "unenforceable_binary_scope" };
    }
  }

  const networkMatched = binding.networkRules.some(
    (rule) =>
      rule.host.toLowerCase() === request.host.toLowerCase() &&
      rule.port === request.port &&
      request.path.startsWith(rule.pathPrefix),
  );
  if (!networkMatched) {
    return { allowed: false, reason: "network_denied" };
  }

  const injection = binding.credentialInjectionRules.find(
    (rule) =>
      rule.host.toLowerCase() === request.host.toLowerCase() &&
      rule.port === request.port &&
      request.path.startsWith(rule.pathPrefix) &&
      (rule.scope === "agent" || rule.binaryPath === request.binaryPath) &&
      (request.headerValue === undefined || request.headerValue === rule.placeholder),
  );

  // Network permission !== credential injection permission.
  if (!injection) {
    return { allowed: true, injectCredential: false };
  }

  const isMutating = request.method !== "GET" && request.method !== "HEAD";
  if (injection.access === "read" && isMutating) {
    return { allowed: false, reason: "read_only_violation" };
  }

  return {
    allowed: true,
    injectCredential: true,
    sourceId: injection.sourceId,
    headerName: injection.headerName,
  };
}

// ─── 3. InstallationPolicyCeiling & Narrow-Only Overrides (A.2 / A.3 / A.9) ──

export type ApprovalPolicyMode = "on-request" | "on-failure" | "never";

export interface AuditCaptureCeiling {
  readonly enabled: boolean;
  readonly contentRetentionDays: number;
  readonly maxItemBytes: number;
  readonly capacityBytes: number;
}

export interface InstallationPolicyCeiling {
  readonly version: string;
  readonly allowedEgressHosts: readonly string[];
  readonly auditCapture: AuditCaptureCeiling;
  readonly allowNamespaceOverride: boolean;
}

export interface NamespacePolicyOverride {
  readonly allowedEgressHosts?: readonly string[];
  readonly auditCapture?: Partial<AuditCaptureCeiling>;
}

export interface EffectivePolicyResult {
  readonly ceilingVersion: string;
  readonly allowedEgressHosts: string[];
  readonly auditCapture: AuditCaptureCeiling;
  readonly approvalPolicy?: ApprovalPolicyMode;
}

export function resolveEffectivePolicy(input: {
  installationCeiling: InstallationPolicyCeiling;
  namespaceOverride?: NamespacePolicyOverride;
  approvalPolicy?: ApprovalPolicyMode;
  autoReviewerEnabled?: boolean;
}): EffectivePolicyResult {
  const { installationCeiling, namespaceOverride, approvalPolicy, autoReviewerEnabled } = input;

  if (
    autoReviewerEnabled === true &&
    approvalPolicy !== "on-request" &&
    approvalPolicy !== "on-failure"
  ) {
    throw new Error("auto_reviewer_requires_explicit_approval_policy");
  }

  const ceilingHosts = installationCeiling.allowedEgressHosts.map((h) => h.toLowerCase());
  const applyOverride = installationCeiling.allowNamespaceOverride && namespaceOverride !== undefined;

  let allowedEgressHosts = [...new Set(ceilingHosts)];
  if (applyOverride && namespaceOverride.allowedEgressHosts) {
    const requested = new Set(namespaceOverride.allowedEgressHosts.map((h) => h.toLowerCase()));
    allowedEgressHosts = allowedEgressHosts.filter((host) => requested.has(host));
  }

  const baseAudit = installationCeiling.auditCapture;
  const ovAudit = applyOverride ? namespaceOverride.auditCapture : undefined;
  const auditCapture: AuditCaptureCeiling = {
    enabled: baseAudit.enabled && (ovAudit?.enabled ?? true),
    contentRetentionDays: Math.min(
      baseAudit.contentRetentionDays,
      ovAudit?.contentRetentionDays ?? baseAudit.contentRetentionDays,
    ),
    maxItemBytes: Math.min(
      baseAudit.maxItemBytes,
      ovAudit?.maxItemBytes ?? baseAudit.maxItemBytes,
    ),
    capacityBytes: Math.min(
      baseAudit.capacityBytes,
      ovAudit?.capacityBytes ?? baseAudit.capacityBytes,
    ),
  };

  return {
    ceilingVersion: installationCeiling.version,
    allowedEgressHosts,
    auditCapture,
    approvalPolicy,
  };
}

// ─── 4. Strict Managed MCP Policy (ISO 42001 A.9) ────────────────────────────

export interface ManagedMcpRule {
  readonly method: string;
  readonly toolGlob?: string;
}

export interface ManagedMcpPolicy {
  readonly strictToolNames: true;
  readonly pinnedVersions: readonly string[];
  readonly allowedRules: readonly ManagedMcpRule[];
  readonly withdrawnSourceIds?: readonly string[];
}

export interface ManagedMcpRequest {
  readonly mcpVersion: string;
  readonly method: string;
  readonly toolName?: string;
  readonly sourceId?: string;
}

function matchesGlob(value: string, pattern: string): boolean {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(value);
}

export function evaluateManagedMcpRequest(input: {
  policy: ManagedMcpPolicy;
  request: ManagedMcpRequest;
}):
  | { allowed: true }
  | {
      allowed: false;
      reason: "unpinned_mcp_version" | "withdrawn_source" | "method_or_tool_denied";
    } {
  const { policy, request } = input;
  if (!policy.pinnedVersions.includes(request.mcpVersion)) {
    return { allowed: false, reason: "unpinned_mcp_version" };
  }
  if (request.sourceId && policy.withdrawnSourceIds?.includes(request.sourceId)) {
    return { allowed: false, reason: "withdrawn_source" };
  }
  const matched = policy.allowedRules.some((rule) => {
    if (rule.method !== request.method) return false;
    if (rule.toolGlob === undefined) return request.toolName === undefined;
    if (request.toolName === undefined) return false;
    return matchesGlob(request.toolName, rule.toolGlob);
  });
  return matched ? { allowed: true } : { allowed: false, reason: "method_or_tool_denied" };
}

// ─── 5. Strands Decider System-1 Confidence Gate ─────────────────────────────

export interface DeciderQuestion {
  readonly mode: "noul" | "choice" | "score";
  readonly options?: readonly string[];
  readonly minConfidence: number;
}

export interface DeciderResult {
  readonly mode: "noul" | "choice" | "score";
  readonly answer: boolean | string | number;
  readonly confidence: number;
  readonly probabilities?: Readonly<Record<string, number>>;
}

export function evaluateDeciderGate(input: {
  result: DeciderResult;
  minConfidence: number;
  highRiskAction: boolean;
}): { decision: "allow" | "deny" | "escalate_hitl"; reason: string } {
  const { result, minConfidence, highRiskAction } = input;
  if (highRiskAction) {
    return { decision: "escalate_hitl", reason: "high_risk_action_requires_human_approval" };
  }
  if (result.confidence < minConfidence) {
    return {
      decision: "escalate_hitl",
      reason: `decider_confidence_below_threshold:${result.confidence}<${minConfidence}`,
    };
  }
  if (result.mode === "noul" && result.answer === false) {
    return { decision: "deny", reason: "decider_noul_false" };
  }
  return { decision: "allow", reason: "decider_confident_allow" };
}

// ─── 6. Strands Stash Progressive-Disclosure Entry ───────────────────────────

export interface StashMountEntry {
  readonly relativePath: string;
  readonly mode: "read-only" | "read-write";
  readonly byteLength: number;
  readonly sha256: string;
  readonly preview: string;
  readonly truncated: boolean;
}

const REDACT_SECRET_RE = new RegExp(
  [
    `(?:${["gh" + "p", "gh" + "o", "github" + "_pat"].join("|")})_[A-Za-z0-9_]+`,
    `${["sk", "ant"].join("-")}-[A-Za-z0-9_-]+`,
    `${"AI"}${"za"}[0-9A-Za-z_-]{10,}`,
    `${"AK"}${"IA"}[0-9A-Z]{16}`,
    `${"xo"}${"x"}[baprs]-[A-Za-z0-9-]+`,
    "Bearer\\s+[A-Za-z0-9._-]{16,}",
  ].join("|"),
  "g",
);

export function redactSensitivePreview(content: string): string {
  return content.replace(REDACT_SECRET_RE, "[REDACTED]");
}

export function buildStashMountEntry(input: {
  relativePath: string;
  content: string;
  maxPreviewChars?: number;
  mode?: "read-only" | "read-write";
}): StashMountEntry {
  const maxPreviewChars = input.maxPreviewChars ?? 240;
  const mode = input.mode ?? "read-only";
  const redacted = redactSensitivePreview(input.content);
  const byteLength = Buffer.byteLength(input.content, "utf8");
  const sha256 = crypto.createHash("sha256").update(input.content, "utf8").digest("hex");
  const truncated = redacted.length > maxPreviewChars;
  const preview = truncated ? `${redacted.slice(0, maxPreviewChars)}...` : redacted;
  return {
    relativePath: input.relativePath,
    mode,
    byteLength,
    sha256,
    preview,
    truncated,
  };
}

// ─── 7. ISO/IEC 42001 Governance Record Schemas (A.4, A.8, A.9, A.10) ────────

export type EvidenceLevel = "local" | "fixture" | "emulator" | "real-cluster" | "live-model";

export interface AiSystemInventoryEntry {
  readonly id: string;
  readonly name: string;
  readonly modelProvider: string;
  readonly modelId: string;
  readonly skills: readonly string[];
  readonly allowedMcpTools: readonly string[];
  readonly dataSources: readonly string[];
  readonly credentialSources: readonly string[];
  readonly intendedUse: string;
  readonly prohibitedUse: string;
  readonly humanOwner: string;
  readonly evidenceLevel: EvidenceLevel;
}

export interface AiSupplierAssessmentRecord {
  readonly provider: string;
  readonly dataCategoriesSent: readonly string[];
  readonly retentionTermsUrl: string;
  readonly checkedAtIso: string;
  readonly credentialCustody: string;
  readonly humanOwner: string;
}

export function validateAiSystemInventoryEntry(entry: AiSystemInventoryEntry): void {
  const requiredStrings: Array<[string, string]> = [
    ["id", entry.id],
    ["name", entry.name],
    ["modelProvider", entry.modelProvider],
    ["modelId", entry.modelId],
    ["intendedUse", entry.intendedUse],
    ["prohibitedUse", entry.prohibitedUse],
    ["humanOwner", entry.humanOwner],
  ];
  for (const [field, val] of requiredStrings) {
    if (!val || !val.trim()) {
      throw new Error(`AiSystemInventoryEntry missing required field: ${field}`);
    }
  }
}

export function validateAiSupplierAssessment(record: AiSupplierAssessmentRecord): void {
  if (!record.provider.trim()) throw new Error("AiSupplierAssessmentRecord requires provider");
  if (!record.retentionTermsUrl.startsWith("https://")) {
    throw new Error("AiSupplierAssessmentRecord retentionTermsUrl must use https://");
  }
  if (!Number.isFinite(Date.parse(record.checkedAtIso))) {
    throw new Error("AiSupplierAssessmentRecord checkedAtIso must be a valid ISO timestamp");
  }
  if (!record.credentialCustody.trim()) {
    throw new Error("AiSupplierAssessmentRecord requires credentialCustody");
  }
  if (!record.humanOwner.trim()) {
    throw new Error("AiSupplierAssessmentRecord requires humanOwner");
  }
  if (record.dataCategoriesSent.length === 0) {
    throw new Error("AiSupplierAssessmentRecord requires non-empty dataCategoriesSent");
  }
}
