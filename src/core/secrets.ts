import { createHash } from "node:crypto";
import type { McpServerConfig, ProviderId } from "../shared/protocol.ts";
import type { Secrets } from "./interfaces.ts";

type McpSecretId = `mcp:${string}`;
export type SecretId = ProviderId | McpSecretId;
export type StoredKeys = Partial<Record<SecretId, string>>;
/** Saves one secret outside the core ("" removes it). Resolves to whether it is kept. */
export type PersistKey = (id: SecretId, value: string) => Promise<boolean>;

const VARIABLES: Record<ProviderId, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  "openai-compatible": "OPENAI_API_KEY",
};
const PROVIDERS = Object.keys(VARIABLES) as ProviderId[];

/**
 * The id holds a hash of what the server runs or connects to. So a secret can
 * never reach another program or address, even when the settings file is
 * edited by hand or by another window.
 */
function mcpPrefix(config: McpServerConfig): McpSecretId {
  const target = config.transport === "stdio" ? [config.command, ...config.args] : [new URL(config.url).href];
  const hash = createHash("sha256").update(JSON.stringify([config.transport, target])).digest("hex").slice(0, 32);
  return `mcp:${config.name}:${hash}:`;
}

/** Holds provider keys and the secrets of MCP servers in memory. A key that was entered wins over the environment. */
export class KeyRing implements Secrets {
  readonly #environment: StoredKeys = {};
  readonly #entered: Map<SecretId, string>;
  readonly #persist: PersistKey | null;
  #persisted: boolean;

  /** `persist` is null in browser mode, where keys live as long as the process. */
  constructor(options: { env?: NodeJS.ProcessEnv; stored?: StoredKeys; persist?: PersistKey | null } = {}) {
    for (const provider of PROVIDERS) {
      const value = options.env?.[VARIABLES[provider]]?.trim();
      if (value) this.#environment[provider] = value;
    }
    this.#entered = new Map(Object.entries(options.stored ?? {}) as [SecretId, string][]);
    this.#persist = options.persist ?? null;
    this.#persisted = this.#persist !== null;
  }

  get persisted(): boolean {
    return this.#persisted;
  }

  get(provider: ProviderId): string | undefined {
    return this.#entered.get(provider) ?? this.#environment[provider];
  }

  async set(id: SecretId, value: string): Promise<void> {
    if (value) this.#entered.set(id, value);
    else this.#entered.delete(id);
    if (this.#persist) this.#persisted = await this.#persist(id, value);
  }

  hasKey(): Record<ProviderId, boolean> {
    return {
      anthropic: this.get("anthropic") !== undefined,
      "openai-compatible": this.get("openai-compatible") !== undefined,
    };
  }

  /** The secrets this exact server may have: its name and its target both match. */
  forMcp(config: McpServerConfig): { values: Record<string, string>; missing: string[] } {
    const prefix = mcpPrefix(config);
    const found = config.secretNames.map((name) => [name, this.#entered.get(`${prefix}${name}`)] as const);
    return {
      values: Object.fromEntries(found.filter((entry): entry is [string, string] => entry[1] !== undefined)),
      missing: found.filter(([, value]) => value === undefined).map(([name]) => name),
    };
  }

  async setMcp(config: McpServerConfig, values: Record<string, string>): Promise<void> {
    const prefix = mcpPrefix(config);
    for (const [name, value] of Object.entries(values)) await this.set(`${prefix}${name}`, value);
  }

  /** Forgets every secret saved under this server name, except those `keep` still uses. */
  async dropMcp(server: string, keep?: McpServerConfig): Promise<void> {
    const kept = new Set(keep?.secretNames.map((name) => mcpPrefix(keep) + name));
    for (const id of [...this.#entered.keys()]) {
      if (id.startsWith(`mcp:${server}:`) && !kept.has(id)) await this.set(id, "");
    }
  }

  /** Takes keys out of text that is about to be shown or logged. */
  redact(text: string): string {
    const secrets = new Set<string>();
    for (const value of [...this.#entered.values(), ...PROVIDERS.map((provider) => this.#environment[provider])]) {
      if (!value) continue;
      secrets.add(value);
      // "Bearer abc": a server may repeat only the second part.
      const token = /^\S+ (\S+)$/.exec(value)?.[1];
      if (token) secrets.add(token);
    }
    for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
      if (secret.length >= 8) text = text.replaceAll(secret, "[key removed]");
    }
    return text;
  }
}
