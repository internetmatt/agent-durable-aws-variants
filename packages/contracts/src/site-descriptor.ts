import type { HarnessIntervention, HarnessTurnContext, ToolCallRequest } from "./index.js";

export const SITE_DESCRIPTOR_SCHEMA = "site.descriptor.v1" as const;

export const SENSITIVE_QUERY_KEYS: ReadonlySet<string> = new Set([
  "token",
  "key",
  "auth",
  "secret",
  "sig",
  "signature",
  "cookie",
  "session",
  "access_token",
  "id_token",
]);

export type SiteScope = "home" | "work";
export type SiteVisibility = "local" | "private" | "public";
export type SiteRenderMode = "iframe" | "external";
export type SitePublicInteraction = "read-only" | "invite-backstage" | "public-guide";
export type SiteDeliveryTarget = "static-deploy" | "edge-proxy" | null;

export interface SiteEmbedPolicy {
  sandbox: string[];
  referrerPolicy: "no-referrer" | "same-origin" | "strict-origin-when-cross-origin";
}

export interface SiteNavigationPolicy {
  allowPath: boolean;
  allowHash: boolean;
  allowQueryKeys: string[];
}

export interface SiteDescriptorV1 {
  schema: typeof SITE_DESCRIPTOR_SCHEMA;
  id: string;
  title: string;
  scope: SiteScope;
  visibility: SiteVisibility;
  domain: string;
  entryUrl: string;
  renderMode: SiteRenderMode;
  publicInteraction: SitePublicInteraction;
  deliveryTarget: SiteDeliveryTarget;
  publicFacadeUrl: string | null;
  embedPolicy: SiteEmbedPolicy;
  navigation: SiteNavigationPolicy;
}

const SITE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ALLOWED_SANDBOX_TOKENS: ReadonlySet<string> = new Set([
  "allow-scripts",
  "allow-same-origin",
  "allow-forms",
  "allow-popups",
  "allow-downloads",
]);
const ALLOWED_REFERRER_POLICIES: ReadonlySet<string> = new Set([
  "no-referrer",
  "same-origin",
  "strict-origin-when-cross-origin",
]);
const VISIBILITY_RANK: Record<SiteVisibility, number> = {
  local: 0,
  private: 1,
  public: 2,
};
const DOUBLE_ENCODED_SEPARATORS = ["%2f", "%5c", "%252f", "%255c"] as const;

function stripTrailingSlashes(value: string): string {
  let s = value;
  while (s.endsWith("/")) {
    s = s.slice(0, -1);
  }
  return s;
}

function stripControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += value[i];
    }
  }
  return out.trim();
}

function hasEncodedSeparator(raw: string): boolean {
  const lower = raw.toLowerCase();
  for (const seq of DOUBLE_ENCODED_SEPARATORS) {
    if (lower.includes(seq)) {
      return true;
    }
  }
  return false;
}

function hasDotDotSegment(rawPath: string): boolean {
  const normalized = rawPath.split("\\").join("/");
  const segments = normalized.split("/");
  return segments.some((seg) => seg === "..");
}

/**
 * Returns true strictly for loopback hostnames (`127.0.0.1`, `localhost`, `::1`, `[::1]`, or `*.localhost`).
 */
export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return (
    lower === "127.0.0.1" ||
    lower === "localhost" ||
    lower === "::1" ||
    lower === "[::1]" ||
    lower.endsWith(".localhost")
  );
}

export interface ValidateEndpointUrlOptions {
  /** Require `https:` unconditionally (e.g. `private` or `public` sites). */
  requireHttps?: boolean;
  /** Allow `http:` only when targeting a loopback hostname. */
  loopbackOnlyHttp?: boolean;
  /** Reject URLs whose pathname contains any forbidden substring (e.g. `"/_pi-roam/"`). */
  forbidPathSubstrings?: readonly string[];
  /** Trim trailing slashes from `normalized` output (default: true). */
  trimTrailingSlashes?: boolean;
}

export type ValidateEndpointUrlResult =
  | { ok: true; url: URL; normalized: string }
  | { ok: false; reason: string };

/**
 * Fail-closed URL validator aligned with `site.descriptor.v1`:
 * - Rejects empty/unparseable URLs and non-`http(s):` schemes
 * - Rejects embedded URL credentials (`user:pass@host`)
 * - Rejects `..` traversal segments and encoded separators (`%2f`, `%5c`, `%252f`, `%255c`)
 * - Enforces HTTPS when `requireHttps` or non-loopback `loopbackOnlyHttp` is set
 * - Rejects forbidden path substrings (e.g. `"/_pi-roam/"`)
 */
export function validateSafeEndpointUrl(
  rawUrl: string,
  options: ValidateEndpointUrlOptions = {},
): ValidateEndpointUrlResult {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) {
    return { ok: false, reason: "empty_url" };
  }
  if (hasEncodedSeparator(trimmed)) {
    return { ok: false, reason: "encoded_path_separator" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: `disallowed_scheme:${parsed.protocol}` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "embedded_credentials_forbidden" };
  }
  if (hasDotDotSegment(parsed.pathname) || hasDotDotSegment(trimmed.slice(parsed.origin.length))) {
    return { ok: false, reason: "path_traversal_forbidden" };
  }

  const isLoopback = isLoopbackHostname(parsed.hostname);
  if (options.requireHttps && parsed.protocol !== "https:") {
    return { ok: false, reason: "https_required" };
  }
  if (options.loopbackOnlyHttp && parsed.protocol === "http:" && !isLoopback) {
    return { ok: false, reason: "plaintext_non_loopback_forbidden" };
  }

  const lowerPath = parsed.pathname.toLowerCase();
  if (options.forbidPathSubstrings) {
    for (const sub of options.forbidPathSubstrings) {
      if (sub && lowerPath.includes(sub.toLowerCase())) {
        return { ok: false, reason: `forbidden_path:${sub}` };
      }
    }
  }

  const shouldTrim = options.trimTrailingSlashes ?? true;
  const normalized = shouldTrim ? stripTrailingSlashes(parsed.toString()) : parsed.toString();
  return { ok: true, url: parsed, normalized };
}

export type SanitizeNavigationResult =
  | { ok: true; sanitized: string }
  | { ok: false; reason: string };

function hasUrlSchemePrefix(input: string): boolean {
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "/" || ch === "?" || ch === "#" || ch === "\\") {
      return false;
    }
    if (ch === ":") {
      return i > 0;
    }
  }
  return false;
}

/**
 * Fail-closed navigation path/query/hash sanitizer for `site.descriptor.v1`.
 */
export function sanitizeSiteNavigationPath(
  rawPath: string,
  navigation: SiteNavigationPolicy,
): SanitizeNavigationResult {
  const input = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!input) {
    return { ok: true, sanitized: "/" };
  }
  if (input.startsWith("//") || input.startsWith("\\") || hasUrlSchemePrefix(input)) {
    return { ok: false, reason: "absolute_or_protocol_relative_redirect_forbidden" };
  }
  if (hasEncodedSeparator(input)) {
    return { ok: false, reason: "encoded_path_separator" };
  }

  let hashPart = "";
  let withoutHash = input;
  const hashIdx = input.indexOf("#");
  if (hashIdx >= 0) {
    hashPart = input.slice(hashIdx);
    withoutHash = input.slice(0, hashIdx);
  }

  let queryPart = "";
  let pathPart = withoutHash;
  const queryIdx = withoutHash.indexOf("?");
  if (queryIdx >= 0) {
    queryPart = withoutHash.slice(queryIdx + 1);
    pathPart = withoutHash.slice(0, queryIdx);
  }

  if (hasDotDotSegment(pathPart)) {
    return { ok: false, reason: "path_traversal_forbidden" };
  }

  const finalPath = navigation.allowPath ? (pathPart.startsWith("/") ? pathPart : `/${pathPart}`) : "/";

  const allowedKeys = new Set(navigation.allowQueryKeys.map((k) => k.toLowerCase()));
  const filteredParams = new URLSearchParams();
  if (queryPart) {
    const incoming = new URLSearchParams(queryPart);
    for (const [k, v] of incoming.entries()) {
      const lowerKey = k.toLowerCase();
      if (SENSITIVE_QUERY_KEYS.has(lowerKey)) {
        return { ok: false, reason: `sensitive_query_key_forbidden:${lowerKey}` };
      }
      if (allowedKeys.has(lowerKey)) {
        filteredParams.append(k, v);
      }
    }
  }

  const serializedQuery = filteredParams.toString();
  const finalHash = navigation.allowHash ? hashPart : "";
  return {
    ok: true,
    sanitized: `${finalPath}${serializedQuery ? `?${serializedQuery}` : ""}${finalHash}`,
  };
}

export interface ValidateSiteDescriptorOptions {
  /** Reject descriptors whose `scope` does not match the owning board's scope (Q10). */
  expectedScope?: SiteScope;
  /** Reject imports attempting to escalate visibility above an existing descriptor (Q10). */
  existingVisibility?: SiteVisibility;
}

export type ValidateSiteDescriptorResult =
  | { ok: true; descriptor: SiteDescriptorV1 }
  | { ok: false; reason: string };

function extractDomainHostname(domain: string): string {
  const trimmed = domain.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    return closeIdx > 0 ? trimmed.slice(0, closeIdx + 1) : trimmed;
  }
  const colonIdx = trimmed.indexOf(":");
  return colonIdx > 0 ? trimmed.slice(0, colonIdx) : trimmed;
}

/**
 * Validates and normalizes an untrusted `site.descriptor.v1` payload (strips unknown fields).
 * Enforces Q10 (scope match + non-escalation) and Q13 (Delivery Target & Public Facade rules).
 */
export function validateSiteDescriptor(
  input: unknown,
  options: ValidateSiteDescriptorOptions = {},
): ValidateSiteDescriptorResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, reason: "descriptor_must_be_object" };
  }
  const raw = input as Record<string, unknown>;

  if (raw.schema !== SITE_DESCRIPTOR_SCHEMA) {
    return { ok: false, reason: "invalid_schema_version" };
  }
  if (typeof raw.id !== "string" || !SITE_ID_RE.test(raw.id)) {
    return { ok: false, reason: "invalid_site_id" };
  }

  const title = typeof raw.title === "string" ? stripControlChars(raw.title) : "";
  if (title.length < 1 || title.length > 80) {
    return { ok: false, reason: "invalid_site_title" };
  }

  if (raw.scope !== "home" && raw.scope !== "work") {
    return { ok: false, reason: "invalid_scope" };
  }
  if (options.expectedScope && raw.scope !== options.expectedScope) {
    return { ok: false, reason: `scope_mismatch:${raw.scope}!=${options.expectedScope}` };
  }

  if (raw.visibility !== "local" && raw.visibility !== "private" && raw.visibility !== "public") {
    return { ok: false, reason: "invalid_visibility" };
  }
  const visibility: SiteVisibility = raw.visibility;
  if (
    options.existingVisibility &&
    VISIBILITY_RANK[visibility] > VISIBILITY_RANK[options.existingVisibility]
  ) {
    return {
      ok: false,
      reason: `visibility_escalation_forbidden:${options.existingVisibility}->${visibility}`,
    };
  }

  const domain = typeof raw.domain === "string" ? raw.domain.trim().toLowerCase() : "";
  if (!domain || domain.includes("/") || domain.includes("@") || domain.includes(" ")) {
    return { ok: false, reason: "invalid_domain" };
  }
  if (visibility === "local" && !isLoopbackHostname(extractDomainHostname(domain))) {
    return { ok: false, reason: "local_domain_must_be_loopback" };
  }

  const entryCheck = validateSafeEndpointUrl(String(raw.entryUrl ?? ""), {
    requireHttps: visibility === "private" || visibility === "public",
    loopbackOnlyHttp: visibility === "local",
    trimTrailingSlashes: false,
  });
  if (!entryCheck.ok) {
    return { ok: false, reason: `invalid_entry_url:${entryCheck.reason}` };
  }
  if (visibility === "local" && !isLoopbackHostname(entryCheck.url.hostname)) {
    return { ok: false, reason: "local_entry_url_must_be_loopback" };
  }

  const renderMode: SiteRenderMode = raw.renderMode === "external" ? "external" : "iframe";
  const publicInteractionRaw = raw.publicInteraction ?? "read-only";
  if (
    publicInteractionRaw !== "read-only" &&
    publicInteractionRaw !== "invite-backstage" &&
    publicInteractionRaw !== "public-guide"
  ) {
    return { ok: false, reason: "invalid_public_interaction" };
  }
  const publicInteraction: SitePublicInteraction = publicInteractionRaw;

  const rawDelivery = raw.deliveryTarget === undefined || raw.deliveryTarget === "none" ? null : raw.deliveryTarget;
  if (rawDelivery !== null && rawDelivery !== "static-deploy" && rawDelivery !== "edge-proxy") {
    return { ok: false, reason: "invalid_delivery_target" };
  }
  const deliveryTarget: SiteDeliveryTarget = rawDelivery;

  const rawFacade =
    raw.publicFacadeUrl === undefined || raw.publicFacadeUrl === null || raw.publicFacadeUrl === ""
      ? null
      : typeof raw.publicFacadeUrl === "string"
        ? raw.publicFacadeUrl.trim()
        : null;
  if (raw.publicFacadeUrl !== undefined && raw.publicFacadeUrl !== null && raw.publicFacadeUrl !== "" && typeof raw.publicFacadeUrl !== "string") {
    return { ok: false, reason: "invalid_public_facade_url" };
  }

  // Q13 rules
  if (visibility === "local" || visibility === "private") {
    if (deliveryTarget !== null) {
      return { ok: false, reason: "delivery_target_only_allowed_on_public" };
    }
    if (publicInteraction !== "read-only") {
      return { ok: false, reason: "public_interaction_only_allowed_on_public" };
    }
    if (rawFacade !== null) {
      return { ok: false, reason: "public_facade_url_only_allowed_on_public" };
    }
  } else {
    if (deliveryTarget === null) {
      return { ok: false, reason: "delivery_target_required_on_public" };
    }
    if (publicInteraction === "public-guide") {
      if (!rawFacade) {
        return { ok: false, reason: "public_facade_url_required_for_public_guide" };
      }
      const facadeCheck = validateSafeEndpointUrl(rawFacade, {
        requireHttps: true,
        forbidPathSubstrings: ["/_pi-roam/"],
      });
      if (!facadeCheck.ok) {
        return { ok: false, reason: `invalid_public_facade_url:${facadeCheck.reason}` };
      }
    } else if (rawFacade !== null) {
      return { ok: false, reason: "public_facade_url_requires_public_guide_mode" };
    }
  }

  const rawEmbed = (raw.embedPolicy ?? {}) as Record<string, unknown>;
  const sandbox = Array.isArray(rawEmbed.sandbox)
    ? rawEmbed.sandbox.filter((tok): tok is string => typeof tok === "string" && ALLOWED_SANDBOX_TOKENS.has(tok))
    : ["allow-scripts", "allow-same-origin"];
  const referrerPolicyRaw =
    typeof rawEmbed.referrerPolicy === "string" && ALLOWED_REFERRER_POLICIES.has(rawEmbed.referrerPolicy)
      ? rawEmbed.referrerPolicy
      : "no-referrer";

  const rawNav = (raw.navigation ?? {}) as Record<string, unknown>;
  const allowQueryKeys = Array.isArray(rawNav.allowQueryKeys)
    ? rawNav.allowQueryKeys
        .filter((k): k is string => typeof k === "string" && k.trim().length > 0)
        .filter((k) => !SENSITIVE_QUERY_KEYS.has(k.toLowerCase()))
    : [];

  return {
    ok: true,
    descriptor: {
      schema: SITE_DESCRIPTOR_SCHEMA,
      id: raw.id,
      title,
      scope: raw.scope,
      visibility,
      domain,
      entryUrl: entryCheck.url.toString(),
      renderMode,
      publicInteraction,
      deliveryTarget,
      publicFacadeUrl: rawFacade,
      embedPolicy: {
        sandbox,
        referrerPolicy: referrerPolicyRaw as SiteEmbedPolicy["referrerPolicy"],
      },
      navigation: {
        allowPath: rawNav.allowPath !== false,
        allowHash: rawNav.allowHash !== false,
        allowQueryKeys,
      },
    },
  };
}

/**
 * Zero-tool, read-only intervention enforcing the ADR 0001 / `site.descriptor.v1` Public Facade
 * blast-radius wall: denies every tool invocation unconditionally.
 */
export function createPublicGuideIntervention(): HarnessIntervention {
  return {
    name: "public-guide-zero-tool-wall",
    evaluateTool(_ctx: HarnessTurnContext, req: ToolCallRequest) {
      return {
        action: "deny",
        reason: `public_guide_zero_tool_wall:${req.toolName}`,
      };
    },
  };
}
