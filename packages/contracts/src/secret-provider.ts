// Vault KV v2 & 1Password secret-provider parity with strict role/namespace separation.
// Never echoes secret values in errors or listing calls.

export type SecretRole = "consumer-read" | "identity-reader" | "identity-writer";
export type SecretNamespace = "app" | "identities";
export type SecretProviderKind = "vault-kv2" | "1password" | "memory";

export interface SecretRef {
  readonly namespace: SecretNamespace;
  readonly key: string;
}

export interface OnePasswordReference {
  readonly vault: string;
  readonly item: string;
  readonly field: string;
}

export interface SecretProviderPort {
  readonly kind: SecretProviderKind;
  readonly role: SecretRole;
  listKeys(namespace: SecretNamespace): Promise<string[]>;
  resolveScoped(input: {
    namespace: SecretNamespace;
    keys?: readonly string[];
    only: readonly string[];
  }): Promise<Record<string, string>>;
  putSecret?(input: {
    namespace: SecretNamespace;
    key: string;
    value: string;
  }): Promise<void>;
}

/**
 * Mirrors Vault KV v2 least-privilege policy split:
 * - consumer-read: reads `app` only (denied `identities`, denied writes)
 * - identity-reader: reads `identities` only (denied `app`, denied writes)
 * - identity-writer: writes `identities` only (denied all reads and `app`)
 */
export function assertSecretRoleAccess(
  role: SecretRole,
  operation: "read" | "write",
  namespace: SecretNamespace,
): void {
  const allowed =
    (role === "consumer-read" && operation === "read" && namespace === "app") ||
    (role === "identity-reader" && operation === "read" && namespace === "identities") ||
    (role === "identity-writer" && operation === "write" && namespace === "identities");

  if (!allowed) {
    throw new Error(`secret_role_denied:${role}:${operation}:${namespace}`);
  }
}

export function parseOnePasswordUri(uri: string): OnePasswordReference {
  const trimmed = uri.trim();
  if (!trimmed.startsWith("op://")) {
    throw new Error("invalid_op_uri:missing_scheme");
  }
  const segments = trimmed.slice("op://".length).split("/");
  if (segments.length !== 3 || segments.some((s) => !s.trim())) {
    throw new Error("invalid_op_uri:expected_vault_item_field");
  }
  return {
    vault: segments[0]!.trim(),
    item: segments[1]!.trim(),
    field: segments[2]!.trim(),
  };
}

function filterToOnly(allEntries: Record<string, string>, only: readonly string[]): Record<string, string> {
  const allow = new Set(only);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(allEntries)) {
    if (allow.has(k)) {
      out[k] = v;
    }
  }
  return out;
}

export type SecretFetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}>;

// ─── 1. Vault KV v2 Adapter ────────────────────────────────────────────────

export interface VaultKv2SecretProviderOptions {
  readonly addr: string;
  readonly token: string;
  readonly role: SecretRole;
  readonly mount?: string;
  readonly appPath?: string;
  readonly identitiesPath?: string;
  readonly fetchImpl?: SecretFetchLike;
}

export class VaultKv2SecretProvider implements SecretProviderPort {
  readonly kind = "vault-kv2" as const;
  readonly role: SecretRole;
  private readonly addr: string;
  private readonly token: string;
  private readonly mount: string;
  private readonly paths: Record<SecretNamespace, string>;
  private readonly fetchImpl: SecretFetchLike;

  constructor(options: VaultKv2SecretProviderOptions) {
    this.role = options.role;
    this.addr = options.addr.replace(/\/+$/, "");
    this.token = options.token;
    this.mount = options.mount ?? "secret";
    this.paths = {
      app: options.appPath ?? "app",
      identities: options.identitiesPath ?? "identities",
    };
    this.fetchImpl = options.fetchImpl ?? (globalThis.fetch as SecretFetchLike);
  }

  private async readKvData(namespace: SecretNamespace): Promise<Record<string, string>> {
    const res = await this.fetchImpl(`${this.addr}/v1/${this.mount}/data/${this.paths[namespace]}`, {
      method: "GET",
      headers: { "X-Vault-Token": this.token, Accept: "application/json" },
    });
    if (!res.ok) {
      throw new Error(`vault_kv2_http_error:${res.status}:${namespace}`);
    }
    const body = (await res.json()) as { data?: { data?: Record<string, unknown> } };
    const raw = body.data?.data ?? {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  }

  async listKeys(namespace: SecretNamespace): Promise<string[]> {
    assertSecretRoleAccess(this.role, "read", namespace);
    const data = await this.readKvData(namespace);
    return Object.keys(data).sort();
  }

  async resolveScoped(input: {
    namespace: SecretNamespace;
    keys?: readonly string[];
    only: readonly string[];
  }): Promise<Record<string, string>> {
    assertSecretRoleAccess(this.role, "read", input.namespace);
    const data = await this.readKvData(input.namespace);
    const requested = input.keys ? input.only.filter((k) => input.keys!.includes(k)) : input.only;
    return filterToOnly(data, requested);
  }

  async putSecret(input: { namespace: SecretNamespace; key: string; value: string }): Promise<void> {
    assertSecretRoleAccess(this.role, "write", input.namespace);
    const res = await this.fetchImpl(`${this.addr}/v1/${this.mount}/data/${this.paths[input.namespace]}`, {
      method: "POST",
      headers: {
        "X-Vault-Token": this.token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ data: { [input.key]: input.value } }),
    });
    if (!res.ok) {
      throw new Error(`vault_kv2_write_error:${res.status}:${input.namespace}`);
    }
  }
}

// ─── 2. 1Password Adapter (Connect REST API & `op read` CLI) ─────────────────

export interface OnePasswordItemMapping {
  readonly vaultId: string;
  readonly itemId: string;
}

export interface OnePasswordConnectOptions {
  readonly mode: "connect";
  readonly role: SecretRole;
  readonly connectUrl: string;
  readonly connectToken: string;
  readonly vaults: Record<SecretNamespace, OnePasswordItemMapping>;
  readonly fetchImpl?: SecretFetchLike;
}

export interface OnePasswordCliOptions {
  readonly mode: "cli";
  readonly role: SecretRole;
  readonly vaults: Record<SecretNamespace, { readonly vault: string; readonly item: string }>;
  readonly keyNames: Record<SecretNamespace, readonly string[]>;
  readonly execOp: (args: readonly string[]) => Promise<string> | string;
}

export type OnePasswordSecretProviderOptions = OnePasswordConnectOptions | OnePasswordCliOptions;

export class OnePasswordSecretProvider implements SecretProviderPort {
  readonly kind = "1password" as const;
  readonly role: SecretRole;
  private readonly options: OnePasswordSecretProviderOptions;

  constructor(options: OnePasswordSecretProviderOptions) {
    this.role = options.role;
    this.options = options;
  }

  private async readConnectFields(namespace: SecretNamespace): Promise<Record<string, string>> {
    if (this.options.mode !== "connect") {
      throw new Error("onepassword_mode_mismatch");
    }
    const fetchImpl = this.options.fetchImpl ?? (globalThis.fetch as SecretFetchLike);
    const mapping = this.options.vaults[namespace];
    const base = this.options.connectUrl.replace(/\/+$/, "");
    const res = await fetchImpl(`${base}/v1/vaults/${mapping.vaultId}/items/${mapping.itemId}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${this.options.connectToken}`,
        Accept: "application/json",
      },
    });
    if (!res.ok) {
      throw new Error(`onepassword_connect_error:${res.status}:${namespace}`);
    }
    const item = (await res.json()) as {
      fields?: Array<{ label?: string; id?: string; value?: string }>;
    };
    const out: Record<string, string> = {};
    for (const field of item.fields ?? []) {
      const name = field.label || field.id;
      if (name && typeof field.value === "string") {
        out[name] = field.value;
      }
    }
    return out;
  }

  async listKeys(namespace: SecretNamespace): Promise<string[]> {
    assertSecretRoleAccess(this.role, "read", namespace);
    if (this.options.mode === "connect") {
      return Object.keys(await this.readConnectFields(namespace)).sort();
    }
    return [...this.options.keyNames[namespace]].sort();
  }

  async resolveScoped(input: {
    namespace: SecretNamespace;
    keys?: readonly string[];
    only: readonly string[];
  }): Promise<Record<string, string>> {
    assertSecretRoleAccess(this.role, "read", input.namespace);
    const requested = input.keys ? input.only.filter((k) => input.keys!.includes(k)) : input.only;

    if (this.options.mode === "connect") {
      const fields = await this.readConnectFields(input.namespace);
      return filterToOnly(fields, requested);
    }

    const mapping = this.options.vaults[input.namespace];
    const allowedKeys = new Set(this.options.keyNames[input.namespace]);
    const out: Record<string, string> = {};
    for (const key of requested) {
      if (!allowedKeys.has(key)) continue;
      const uri = `op://${mapping.vault}/${mapping.item}/${key}`;
      parseOnePasswordUri(uri);
      const value = (await this.options.execOp(["read", uri])).trim();
      if (value) out[key] = value;
    }
    return out;
  }

  async putSecret(input: { namespace: SecretNamespace; key: string; value: string }): Promise<void> {
    assertSecretRoleAccess(this.role, "write", input.namespace);
    if (this.options.mode !== "cli") {
      throw new Error("onepassword_write_requires_cli_or_service_account");
    }
    const mapping = this.options.vaults[input.namespace];
    const ref = `${input.key}=${input.value}`;
    await this.options.execOp([
      "item",
      "edit",
      mapping.item,
      "--vault",
      mapping.vault,
      ref,
    ]);
  }
}

// ─── 3. Deterministic In-Memory Adapter (tests & offline dev) ────────────────

export class InMemorySecretProvider implements SecretProviderPort {
  readonly kind = "memory" as const;
  readonly role: SecretRole;
  private readonly store: Record<SecretNamespace, Map<string, string>>;

  constructor(options: {
    role: SecretRole;
    app?: Readonly<Record<string, string>>;
    identities?: Readonly<Record<string, string>>;
  }) {
    this.role = options.role;
    this.store = {
      app: new Map(Object.entries(options.app ?? {})),
      identities: new Map(Object.entries(options.identities ?? {})),
    };
  }

  async listKeys(namespace: SecretNamespace): Promise<string[]> {
    assertSecretRoleAccess(this.role, "read", namespace);
    return [...this.store[namespace].keys()].sort();
  }

  async resolveScoped(input: {
    namespace: SecretNamespace;
    keys?: readonly string[];
    only: readonly string[];
  }): Promise<Record<string, string>> {
    assertSecretRoleAccess(this.role, "read", input.namespace);
    const requested = input.keys ? input.only.filter((k) => input.keys!.includes(k)) : input.only;
    const out: Record<string, string> = {};
    for (const key of requested) {
      const value = this.store[input.namespace].get(key);
      if (value !== undefined) out[key] = value;
    }
    return out;
  }

  async putSecret(input: { namespace: SecretNamespace; key: string; value: string }): Promise<void> {
    assertSecretRoleAccess(this.role, "write", input.namespace);
    this.store[input.namespace].set(input.key, input.value);
  }
}
