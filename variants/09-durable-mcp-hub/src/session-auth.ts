import crypto from "node:crypto";

export type PrincipalKind = "user" | "device" | "node" | "fleet" | "agent" | "entity";

export interface BrowserSessionGrant {
  readonly sessionId: string;
  readonly userId: string;
  readonly tenantId: string;
  readonly allowedTools: readonly string[];
  readonly allowedResourcePrefixes: readonly string[];
}

export interface DeviceAuthorizationRecord {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly principalKind: PrincipalKind;
  readonly principalId: string;
  readonly deviceId: string;
  readonly peerNetwork?: "tailscale" | "vpn" | "loopback";
  readonly peerId?: string;
  readonly requestedTools: readonly string[];
  readonly requestedResourcePrefixes: readonly string[];
  readonly expiresAtEpochSeconds: number;
  approved: boolean;
}

export interface McpSessionClaims {
  readonly tokenId: string;
  readonly principalKind: PrincipalKind;
  readonly principalId: string;
  readonly deviceId: string;
  readonly peerNetwork?: "tailscale" | "vpn" | "loopback";
  readonly peerId?: string;
  readonly tenantId: string;
  readonly approvedByUserId: string;
  readonly browserSessionId: string;
  readonly allowedTools: readonly string[];
  readonly allowedResourcePrefixes: readonly string[];
  readonly ceilingVersion: string;
  readonly iat: number;
  readonly exp: number;
}

function base64urlEncode(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

function timingSafeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function matchesPattern(value: string, pattern: string): boolean {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(value);
}

function intersectAllowlist(
  primary: readonly string[],
  ...others: Array<readonly string[]>
): string[] {
  const allMatch = (candidate: string) =>
    others.every((list) => list.some((p) => matchesPattern(candidate, p)));
  const out = new Set<string>();
  for (const item of primary) {
    if (allMatch(item)) out.add(item);
  }
  return [...out];
}

function intersectPrefixes(
  requested: readonly string[],
  browserPrefixes: readonly string[],
  ceilingPrefixes: readonly string[],
): string[] {
  const out = new Set<string>();
  for (const req of requested) {
    const okBrowser = browserPrefixes.some((bp) => req.startsWith(bp));
    const okCeiling = ceilingPrefixes.some((cp) => req.startsWith(cp));
    if (okBrowser && okCeiling) out.add(req);
  }
  return [...out];
}

/**
 * OAuth 2.1 Device Authorization + Browser-Session Token Attenuation + Immediate Revocation.
 * Devices/agents/nodes never inherit full browser authority: minted tokens are always the
 * strict intersection of (requested ∩ granted ∩ browserSession ∩ installationCeiling).
 */
export class McpSessionAuthManager {
  private readonly signingKey: string;
  private readonly deviceAuthBaseUrl: string;
  private readonly pendingByUserCode = new Map<string, DeviceAuthorizationRecord>();
  private readonly issuedByDeviceCode = new Map<string, { sessionToken: string; claims: McpSessionClaims }>();
  private readonly revokedDeviceIds = new Set<string>();
  private readonly revokedTokenIds = new Set<string>();

  constructor(options: { signingKey: string; deviceAuthBaseUrl: string }) {
    if (!options.signingKey || options.signingKey.length < 16) {
      throw new Error("McpSessionAuthManager requires a signingKey of at least 16 characters.");
    }
    this.signingKey = options.signingKey;
    this.deviceAuthBaseUrl = options.deviceAuthBaseUrl.replace(/\/+$/, "");
  }

  private signCompact(payloadB64: string): string {
    return crypto.createHmac("sha256", this.signingKey).update(payloadB64, "utf8").digest("base64url");
  }

  startDeviceAuthorization(input: {
    principalKind: PrincipalKind;
    principalId: string;
    deviceId: string;
    peerNetwork?: "tailscale" | "vpn" | "loopback";
    peerId?: string;
    requestedTools: readonly string[];
    requestedResourcePrefixes: readonly string[];
    nowEpochSeconds: number;
    ttlSeconds?: number;
  }): {
    deviceCode: string;
    userCode: string;
    verificationUri: string;
    expiresAtEpochSeconds: number;
  } {
    const deviceCode = crypto.randomBytes(18).toString("base64url");
    const rawUser = crypto.randomBytes(4).toString("hex").toUpperCase();
    const userCode = `${rawUser.slice(0, 4)}-${rawUser.slice(4, 8)}`;
    const expiresAtEpochSeconds = input.nowEpochSeconds + (input.ttlSeconds ?? 600);
    const verificationUri = `${this.deviceAuthBaseUrl}/auth/device?code=${userCode}`;

    const record: DeviceAuthorizationRecord = {
      deviceCode,
      userCode,
      verificationUri,
      principalKind: input.principalKind,
      principalId: input.principalId,
      deviceId: input.deviceId,
      peerNetwork: input.peerNetwork,
      peerId: input.peerId,
      requestedTools: [...input.requestedTools],
      requestedResourcePrefixes: [...input.requestedResourcePrefixes],
      expiresAtEpochSeconds,
      approved: false,
    };
    this.pendingByUserCode.set(userCode, record);
    return { deviceCode, userCode, verificationUri, expiresAtEpochSeconds };
  }

  approveDeviceInBrowserSession(input: {
    userCode: string;
    browserSession: BrowserSessionGrant;
    grantedTools?: readonly string[];
    grantedResourcePrefixes?: readonly string[];
    ceilingTools: readonly string[];
    ceilingResourcePrefixes: readonly string[];
    ceilingVersion: string;
    ttlSeconds: number;
    nowEpochSeconds: number;
  }): { sessionToken: string; claims: McpSessionClaims } {
    const pending = this.pendingByUserCode.get(input.userCode);
    if (!pending) {
      throw new Error("unknown_user_code");
    }
    if (pending.approved) {
      throw new Error("device_code_already_approved");
    }
    if (input.nowEpochSeconds >= pending.expiresAtEpochSeconds) {
      throw new Error("device_code_expired");
    }
    if (this.revokedDeviceIds.has(pending.deviceId)) {
      throw new Error("device_revoked");
    }

    const grantedTools = input.grantedTools ?? pending.requestedTools;
    const allowedTools = intersectAllowlist(
      pending.requestedTools,
      grantedTools,
      input.browserSession.allowedTools,
      input.ceilingTools,
    );

    const grantedPrefixes = input.grantedResourcePrefixes ?? pending.requestedResourcePrefixes;
    const allowedResourcePrefixes = intersectPrefixes(
      pending.requestedResourcePrefixes.filter((p) => grantedPrefixes.some((gp) => p.startsWith(gp))),
      input.browserSession.allowedResourcePrefixes,
      input.ceilingResourcePrefixes,
    );

    const claims: McpSessionClaims = {
      tokenId: crypto.randomUUID(),
      principalKind: pending.principalKind,
      principalId: pending.principalId,
      deviceId: pending.deviceId,
      peerNetwork: pending.peerNetwork,
      peerId: pending.peerId,
      tenantId: input.browserSession.tenantId,
      approvedByUserId: input.browserSession.userId,
      browserSessionId: input.browserSession.sessionId,
      allowedTools,
      allowedResourcePrefixes,
      ceilingVersion: input.ceilingVersion,
      iat: input.nowEpochSeconds,
      exp: input.nowEpochSeconds + input.ttlSeconds,
    };

    const payloadB64 = base64urlEncode(JSON.stringify(claims));
    const sig = this.signCompact(payloadB64);
    const sessionToken = `${payloadB64}.${sig}`;
    pending.approved = true;
    const result = { sessionToken, claims };
    this.issuedByDeviceCode.set(pending.deviceCode, result);
    return result;
  }

  pollDeviceToken(deviceCode: string): { status: "pending" } | { status: "approved"; sessionToken: string; claims: McpSessionClaims } {
    const issued = this.issuedByDeviceCode.get(deviceCode);
    if (!issued) return { status: "pending" };
    return { status: "approved", ...issued };
  }

  verifySessionToken(
    token: string | undefined,
    nowEpochSeconds: number,
    observedPeerId?: string,
  ): { ok: true; claims: McpSessionClaims } | { ok: false; reason: string } {
    if (!token) return { ok: false, reason: "missing_token" };
    const parts = token.split(".");
    if (parts.length !== 2) return { ok: false, reason: "malformed_token" };
    const [payloadB64, sig] = parts as [string, string];
    const expectedSig = this.signCompact(payloadB64);
    if (!timingSafeEqualUtf8(expectedSig, sig)) {
      return { ok: false, reason: "invalid_signature" };
    }
    let claims: McpSessionClaims;
    try {
      claims = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as McpSessionClaims;
    } catch {
      return { ok: false, reason: "invalid_payload" };
    }
    if (nowEpochSeconds >= claims.exp) {
      return { ok: false, reason: "token_expired" };
    }
    if (this.revokedTokenIds.has(claims.tokenId)) {
      return { ok: false, reason: "token_revoked" };
    }
    if (this.revokedDeviceIds.has(claims.deviceId)) {
      return { ok: false, reason: "device_revoked" };
    }
    if (claims.peerId && observedPeerId !== claims.peerId) {
      return { ok: false, reason: "peer_identity_mismatch" };
    }
    return { ok: true, claims };
  }

  revokeDevice(deviceId: string): void {
    this.revokedDeviceIds.add(deviceId);
  }

  revokeToken(tokenId: string): void {
    this.revokedTokenIds.add(tokenId);
  }
}
