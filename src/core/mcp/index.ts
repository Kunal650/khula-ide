/**
 * The user's MCP servers. They come only from the user's own settings, never
 * from a project, and run only while a trusted project is open.
 */
import type { FetchLike } from "@modelcontextprotocol/client";
import { CoreError, type McpServerConfig, type McpServerState } from "../../shared/protocol.ts";
import type { Emit, McpHub, McpTool } from "../interfaces.ts";
import type { KeyRing } from "../secrets.ts";
import type { StateStore } from "../state.ts";
import { beginSignIn, readGrant, useGrant } from "./oauth.ts";
import { Connection, DEFAULT_LIMITS, type McpLimits } from "./connection.ts";

const MAX_SERVERS = 50;

export interface McpServiceOptions {
  state: StateStore;
  keys: KeyRing;
  emit: Emit;
  childEnv: () => NodeJS.ProcessEnv;
  /** The open project if it is trusted, else null. */
  getRoot: () => string | null;
  limits?: Partial<McpLimits>;
  /** For tests, which have no server on the internet. */
  signInFetch?: FetchLike;
}

export class McpService implements McpHub {
  readonly #options: McpServiceOptions;
  readonly #limits: McpLimits;
  readonly #connections = new Map<string, Connection>();
  /** Sign-ins that wait for the person, by server. */
  readonly #signingIn = new Map<string, AbortController>();
  /** Why the last sign-in did not work. */
  readonly #signInProblems = new Map<string, string>();
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: McpServiceOptions) {
    this.#options = options;
    this.#limits = { ...DEFAULT_LIMITS, ...options.limits };
  }

  // ----------------------------------------------------------- for clients

  list(): McpServerState[] {
    return this.#options.state.mcpServers.map((config) => {
      const missing = this.#options.keys.forMcp(config).missing;
      const connection = this.#connections.get(config.name);
      const [state, message] = this.#stateOf(config, missing, connection);
      return {
        config: structuredClone(config),
        state,
        ...(message ? { message } : {}),
        ...(connection?.challenge && state === "failed" ? { signIn: "needed" as const } : this.#options.keys.grantFor(config) ? { signIn: "active" as const } : {}),
        missingSecrets: missing,
        tools: connection?.state === "ready" ? connection.tools.map(({ name, description }) => ({ name, description })) : [],
      };
    });
  }

  #stateOf(config: McpServerConfig, missing: string[], connection: Connection | undefined): [McpServerState["state"], string?] {
    if (!config.enabled) return ["off"];
    if (missing.length > 0) return ["failed", `Enter the value of ${missing.join(", ")}. ${this.#options.keys.persisted ? "It is not stored for this server." : "Without a system keychain, Khula forgets it when it stops."}`];
    if (connection) return [connection.state, connection.state === "failed" ? this.#signInProblems.get(config.name) ?? connection.message : connection.message];
    return ["off", "Starts when a trusted folder is open."];
  }

  save(config: McpServerConfig, secrets: Record<string, string> = {}): Promise<McpServerState[]> {
    return this.#change(async () => {
      const { state, keys } = this.#options;
      const isNew = !state.mcpServers.some((server) => server.name === config.name);
      if (isNew && state.mcpServers.length >= MAX_SERVERS) throw new CoreError("bad-request", `There can be at most ${MAX_SERVERS} servers.`);
      this.#endSignIn(config.name);
      await this.#disconnect(config.name);
      // First, so that a crash in between cannot leave secrets behind for a changed server.
      await keys.dropMcp(config.name, config);
      await state.updateMcpServers((servers) =>
        servers.some((server) => server.name === config.name)
          ? servers.map((server) => (server.name === config.name ? config : server))
          : [...servers, config]);
      await keys.setMcp(config, secrets);
    });
  }

  remove(name: string): Promise<McpServerState[]> {
    return this.#change(async () => {
      this.#find(name);
      this.#endSignIn(name);
      await this.#disconnect(name);
      await this.#options.keys.dropMcp(name);
      await this.#options.state.updateMcpServers((servers) => servers.filter((server) => server.name !== name));
    });
  }

  reconnect(name: string): Promise<McpServerState[]> {
    return this.#change(async () => {
      this.#find(name);
      await this.#disconnect(name);
    });
  }

  /** Resolves to the page to sign in at. The person opens it, and the server connects once they have come back. */
  async signIn(name: string): Promise<{ url: string; host: string }> {
    const config = this.#find(name);
    const challenge = this.#connections.get(name)?.challenge;
    if (config.transport !== "http" || !challenge) throw new CoreError("bad-request", "This server does not ask for a sign-in.");
    this.#endSignIn(name);
    const waiting = new AbortController();
    this.#signingIn.set(name, waiting);
    const { signInFetch: fetchFn, keys } = this.#options;
    try {
      const { page, done } = await beginSignIn({ serverUrl: config.url, challenge, signal: waiting.signal, ...(fetchFn && { fetchFn }) });
      void done.then(async (grant) => {
        await this.#change(async () => {
          // The server may have been changed or removed since.
          if (waiting.signal.aborted) return;
          this.#endSignIn(name);
          await keys.setGrant(config, JSON.stringify(grant));
          await this.#disconnect(name);
        });
      }).catch((error: unknown) => {
        if (waiting.signal.aborted) return;
        this.#endSignIn(name);
        this.#signInProblems.set(name, keys.redact(error instanceof Error ? error.message : "The sign-in did not work."));
        this.#changed();
      });
      return { url: page.href, host: page.host };
    } catch (error) {
      if (this.#signingIn.get(name) === waiting) this.#signingIn.delete(name);
      throw error;
    }
  }

  /** Khula forgets the sign-in. The server may still list it. */
  signOut(name: string): Promise<McpServerState[]> {
    return this.#change(async () => {
      const config = this.#find(name);
      this.#endSignIn(name);
      await this.#disconnect(name);
      await this.#options.keys.setGrant(config, "");
    });
  }

  #endSignIn(name: string): void {
    this.#signInProblems.delete(name);
    const waiting = this.#signingIn.get(name);
    this.#signingIn.delete(name);
    waiting?.abort();
  }

  #find(name: string): McpServerConfig {
    const config = this.#options.state.mcpServers.find((server) => server.name === name);
    if (!config) throw new CoreError("not-found", `There is no MCP server "${name}".`);
    return config;
  }

  /** Changes happen one after the other, and what should run follows from the result. */
  #change(task: () => Promise<void>): Promise<McpServerState[]> {
    const result = this.#queue.then(async () => {
      try {
        await task();
      } finally {
        this.#reconcile();
        this.#changed();
      }
      return this.list();
    });
    this.#queue = result.catch(() => {});
    return result;
  }

  #changed(): void {
    this.#options.emit("mcp.changed", this.list());
  }

  // ------------------------------------------------------------- lifecycle

  /** Starts and stops servers to match the settings and the open project. */
  sync(): Promise<unknown> {
    return this.#change(async () => {
      const root = this.#options.getRoot();
      const others = [...this.#connections.values()].filter((connection) => connection.options.root !== root);
      await Promise.all(others.map((connection) => this.#disconnect(connection.options.config.name)));
    });
  }

  /** Ends all servers. Nothing starts again before the next change or sync(). */
  async stop(): Promise<void> {
    await Promise.all([...this.#connections.keys()].map((name) => this.#disconnect(name)));
  }

  #reconcile(): void {
    const { state, keys, childEnv, getRoot } = this.#options;
    const root = getRoot();
    if (!root) return;
    for (const config of state.mcpServers) {
      if (!config.enabled || this.#connections.has(config.name)) continue;
      const { values, missing } = keys.forMcp(config);
      if (missing.length > 0) continue;
      const grant = config.transport === "http" ? readGrant(keys.grantFor(config)) : null;
      const { signInFetch: fetchFn } = this.#options;
      const auth = grant && config.transport === "http"
        ? useGrant({
          grant, serverUrl: config.url, ...(fetchFn && { fetchFn }),
          // Not after a sign-out, which must stay one.
          save: async (next) => { if (keys.grantFor(config)) await keys.setGrant(config, JSON.stringify(next)); },
        })
        : null;
      const connection = new Connection({
        config, secrets: values, root, childEnv, auth,
        limits: this.#limits,
        redact: (text) => keys.redact(text),
        onChange: () => { if (this.#connections.get(config.name) === connection) this.#changed(); },
      });
      this.#connections.set(config.name, connection);
      connection.start();
    }
  }

  async #disconnect(name: string): Promise<void> {
    const connection = this.#connections.get(name);
    this.#connections.delete(name);
    await connection?.stop();
  }

  // ---------------------------------------------------------- for the agent

  #active(): Connection[] {
    const root = this.#options.getRoot();
    return root ? [...this.#connections.values()].filter((connection) => connection.options.root === root && connection.state === "ready") : [];
  }

  tools(): McpTool[] {
    return this.#active().flatMap((connection) => connection.tools);
  }

  async settled(signal: AbortSignal): Promise<string[]> {
    const stop = AbortSignal.any([signal, AbortSignal.timeout(this.#limits.settleMs)]);
    const stopped = new Promise<void>((resolve) => {
      if (stop.aborted) resolve();
      stop.addEventListener("abort", () => resolve(), { once: true });
    });
    const untried = () => {
      const root = this.#options.getRoot();
      return root ? [...this.#connections.values()].filter((connection) => connection.options.root === root && connection.untried) : [];
    };
    // The queue first: a project that was just opened has its servers started there.
    await Promise.race([this.#queue.then(() => Promise.all(untried().map((connection) => connection.tried))), stopped]);
    return untried().map((connection) => connection.options.config.name);
  }

  async call(server: string, tool: string, input: unknown, signal: AbortSignal): Promise<{ text: string; isError: boolean }> {
    if (!this.#options.getRoot()) throw new CoreError("untrusted", "MCP tools run only in a trusted project.");
    const connection = this.#active().find((candidate) => candidate.options.config.name === server);
    const known = connection?.tools.find((candidate) => candidate.name === tool);
    if (!connection || !known) throw new CoreError("not-found", `The MCP server "${server}" does not offer this tool right now.`);
    return connection.call(known, input, signal);
  }
}
