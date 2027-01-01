import { createHash } from "node:crypto";
import { serverOf } from "../shared/models.ts";
import { CoreError, type McpServerConfig, type ModelConfig, type OutsideAgentConfig, type ProviderId } from "../shared/protocol.ts";
import type { Secrets } from "./interfaces.ts";

type McpSecretId = `mcp:${string}`;
type AgentSecretId = `agent:${string}`;
/** `server:` and the scheme, name and port of the server that the key is for. */
type ServerSecretId = `server:${string}`;
/** "openai-compatible" is from before version 0.3, when one key went to whichever server was set. */
export type SecretId = ProviderId | McpSecretId | ServerSecretId | AgentSecretId;
export type StoredKeys = Partial<Record<SecretId, string>>;
/** Saves one secret outside the core ("" removes it). Resolves to whether it is kept. */
export type PersistKey = (id: SecretId, value: string) => Promise<boolean>;

const VARIABLES: Record<ProviderId, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  "openai-compatible": "OPENAI_API_KEY",
};
const PROVIDERS = Object.keys(VARIABLES) as ProviderId[];

type Server = Pick<ModelConfig, "provider" | "baseUrl">;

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

/** Tied to the exact command and its variables, for the same reason. */
function agentPrefix({ name, command, args, env }: OutsideAgentConfig): AgentSecretId {
  return `agent:${name}:${createHash("sha256").update(JSON.stringify([command, args, Object.entries(env).sort(([a], [b]) => (a < b ? -1 : 1))])).digest("hex").slice(0, 32)}:`;
}

const GRANT = ":oauth";

/** The parts of a stored sign-in that must never be shown. */
function grantSecrets(value: string): string[] {
  try {
    const { client, tokens } = JSON.parse(value) as { client?: Record<string, unknown>; tokens?: Record<string, unknown> };
    return [tokens?.access_token, tokens?.refresh_token, tokens?.id_token, client?.client_secret, client?.registration_access_token].filter((part) => typeof part === "string");
  } catch {
    return [];
  }
}

/** Holds provider keys and the secrets of MCP servers and outside agents in memory. A key that was entered wins over the environment. */
export class KeyRing implements Secrets {
  readonly #environment: StoredKeys = {};
  /** The one server that OPENAI_API_KEY is for. */
  readonly #environmentServer: string | null;
  readonly #entered: Map<SecretId, string>;
  readonly #persist: PersistKey | null;
  #persisted: boolean;

  /** `persist` is null in browser mode, where keys live as long as the process. */
  constructor(options: { env?: NodeJS.ProcessEnv; stored?: StoredKeys; persist?: PersistKey | null } = {}) {
    for (const provider of PROVIDERS) {
      const value = options.env?.[VARIABLES[provider]]?.trim();
      if (value) this.#environment[provider] = value;
    }
    this.#environmentServer = serverOf({ provider: "openai-compatible", baseUrl: options.env?.OPENAI_BASE_URL ?? "" });
    this.#entered = new Map(Object.entries(options.stored ?? {}) as [SecretId, string][]);
    this.#persist = options.persist ?? null;
    this.#persisted = this.#persist !== null;
  }

  get persisted(): boolean {
    return this.#persisted;
  }

  /** Only the key for this very server: switching models must not show one company's key to another. */
  get(model: Server): string | undefined {
    if (model.provider === "anthropic") return this.#entered.get("anthropic") ?? this.#environment.anthropic;
    const server = serverOf(model);
    if (server === null) return undefined;
    return this.#entered.get(`server:${server}`) ??
      (server === this.#environmentServer ? this.#environment["openai-compatible"] : undefined);
  }

  async setFor(model: Server, value: string): Promise<void> {
    const server = serverOf(model);
    if (server === null) throw new CoreError("bad-request", "Enter the address of the server first.");
    await this.set(model.provider === "anthropic" ? "anthropic" : `server:${server}`, value);
  }

  /** Until version 0.3 there was one key and one model. So the key belongs to the server of that model. */
  async adoptOldKey(model: Server): Promise<void> {
    const old = this.#entered.get("openai-compatible");
    if (!old || model.provider !== "openai-compatible" || serverOf(model) === null) return;
    if (this.get(model) === undefined) await this.setFor(model, old);
    await this.set("openai-compatible", "");
  }

  /** Servers that a key is there for. */
  servers(): string[] {
    const found = [...this.#entered.keys()].flatMap((id) => (id.startsWith("server:") ? [id.slice(7)] : []));
    if (this.get({ provider: "anthropic" })) found.push(serverOf({ provider: "anthropic" })!);
    if (this.#environment["openai-compatible"] && this.#environmentServer) found.push(this.#environmentServer);
    return [...new Set(found)];
  }

  values(): string[] {
    return [...this.#entered].filter(([id]) => !id.startsWith("mcp:")).map(([, value]) => value)
      .concat(Object.values(this.#environment).filter((value) => value !== undefined));
  }

  async set(id: SecretId, value: string): Promise<void> {
    if (value) this.#entered.set(id, value);
    else this.#entered.delete(id);
    if (this.#persist) this.#persisted = await this.#persist(id, value);
  }

  /** The secrets this exact server may have: its name and its target both match. */
  forMcp(config: McpServerConfig): { values: Record<string, string>; missing: string[] } {
    return this.#named(mcpPrefix(config), config.secretNames);
  }

  /** The secrets this exact program may have. */
  forAgent(config: OutsideAgentConfig): { values: Record<string, string>; missing: string[] } {
    return this.#named(agentPrefix(config), config.secretNames);
  }

  async setAgent(config: OutsideAgentConfig, values: Record<string, string>): Promise<void> {
    for (const [name, value] of Object.entries(values)) await this.set(`${agentPrefix(config)}${name}`, value);
  }

  /** Forgets every secret of the agent of this name, except those `keep` still uses. */
  async dropAgent(agent: string, keep?: OutsideAgentConfig): Promise<void> {
    const kept = new Set<string>(keep?.secretNames.map((name) => agentPrefix(keep) + name));
    for (const id of [...this.#entered.keys()]) {
      if (id.startsWith(`agent:${agent}:`) && !kept.has(id)) await this.set(id, "");
    }
  }

  #named(prefix: McpSecretId | AgentSecretId, names: readonly string[]): { values: Record<string, string>; missing: string[] } {
    const found = names.map((name) => [name, this.#entered.get(`${prefix}${name}`)] as const);
    return {
      values: Object.fromEntries(found.filter((entry): entry is [string, string] => entry[1] !== undefined)),
      missing: found.filter(([, value]) => value === undefined).map(([name]) => name),
    };
  }

  async setMcp(config: McpServerConfig, values: Record<string, string>): Promise<void> {
    const prefix = mcpPrefix(config);
    for (const [name, value] of Object.entries(values)) await this.set(`${prefix}${name}`, value);
  }

  /** What a sign-in in the browser gave for this exact server. ":" cannot be in the name of a header. */
  grantFor(config: McpServerConfig): string | undefined {
    return this.#entered.get(`${mcpPrefix(config)}${GRANT}`);
  }

  setGrant(config: McpServerConfig, value: string): Promise<void> {
    return this.set(`${mcpPrefix(config)}${GRANT}`, value);
  }

  /** Forgets every secret saved under this server name, except those `keep` still uses. */
  async dropMcp(server: string, keep?: McpServerConfig): Promise<void> {
    const kept = new Set(keep && [...keep.secretNames, GRANT].map((name) => mcpPrefix(keep) + name));
    for (const id of [...this.#entered.keys()]) {
      if (id.startsWith(`mcp:${server}:`) && !kept.has(id)) await this.set(id, "");
    }
  }

  /** Takes keys out of text that is about to be shown or logged. */
  redact(text: string): string {
    const secrets = new Set<string>();
    for (const [id, value] of this.#entered) if (id.endsWith(GRANT)) for (const part of grantSecrets(value)) secrets.add(part);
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
