/** The connection to one MCP server: connects, watches over it, connects again. */
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { type AuthProvider, Client, InsufficientScopeError, ProtocolError, SdkError, SdkErrorCode, SdkHttpError, UnauthorizedError } from "@modelcontextprotocol/client";
import { z } from "zod";
import { CoreError, type McpServerConfig, type McpServerState } from "../../shared/protocol.ts";
import type { McpTool } from "../interfaces.ts";
import { remoteServer } from "./http.ts";
import type { ServerLink } from "./link.ts";
import type { Challenge } from "./oauth.ts";
import { localServer } from "./stdio.ts";
import { oneLine, resultText } from "./text.ts";

export interface McpLimits {
  /** Until the tools are known. Long, because npx may have to download the server first. */
  connectMs: number;
  /** How long a message to the agent waits for servers that are just starting. */
  settleMs: number;
  /** For one call without a sign of progress, and in all. */
  callMs: number;
  callTotalMs: number;
  /** Doubles with each attempt. */
  retryMs: number;
  retries: number;
  /** After this long, a connection that is lost counts as one that worked. */
  stableMs: number;
}
export const DEFAULT_LIMITS: McpLimits = {
  connectMs: 90_000, settleMs: 10_000, callMs: 120_000, callTotalMs: 15 * 60_000, retryMs: 1_000, retries: 5, stableMs: 60_000,
};

const MAX_TOOLS = 200;
const MAX_PAGES = 50;
const MAX_DESCRIPTION = 4_000;
const MAX_SCHEMA = 64_000;
const MAX_NAME = 256;
/** Messages in one second. More is a flood that would keep the core busy. */
const MAX_RATE = 2_000;
const LIST_AGAIN_MS = 1_000;

const pageSchema = z.object({ tools: z.array(z.unknown()), nextCursor: z.string().optional() });
const toolSchema = z.object({
  name: z.string().min(1).max(MAX_NAME),
  description: z.string().optional().catch(undefined),
  inputSchema: z.record(z.string(), z.unknown()),
});

export interface ConnectionOptions {
  config: McpServerConfig;
  secrets: Record<string, string>;
  /** Of a sign-in in the browser, if there was one. */
  auth: AuthProvider | null;
  /** The open, trusted project. */
  root: string;
  childEnv(): NodeJS.ProcessEnv;
  redact(text: string): string;
  limits: McpLimits;
  onChange(): void;
}

interface Problem {
  message: string;
  /** Whether it may go away by itself. */
  retry: boolean;
}

export class Connection {
  readonly options: ConnectionOptions;
  state: McpServerState["state"] = "connecting";
  message: string | undefined;
  tools: McpTool[] = [];
  /** Set when the server asks for a sign-in that a browser could give. */
  challenge: Challenge | null = null;
  readonly #stopped = new AbortController();
  readonly #tried = Promise.withResolvers<void>();
  /** Whether the first attempt to connect is still going on. */
  untried = true;
  #running: Promise<void> | null = null;
  #client: Client | null = null;
  #link: ServerLink | null = null;
  /** Settles the promise that #once waits for. */
  #ended: (problem: Problem) => void = () => {};

  constructor(options: ConnectionOptions) {
    this.options = options;
  }

  /** Resolves when the first attempt to connect has ended, well or badly. */
  get tried(): Promise<void> {
    return this.#tried.promise;
  }

  #endFirstTry(): void {
    this.untried = false;
    this.#tried.resolve();
  }

  start(): void {
    this.#running ??= this.#run().catch(() => this.#set("failed", "The connection ended because of an unexpected error."));
  }

  async stop(): Promise<void> {
    this.#stopped.abort();
    await this.#running;
  }

  async #run(): Promise<void> {
    const { limits } = this.options;
    const { signal } = this.#stopped;
    for (let failures = 0; !signal.aborted;) {
      const problem = await this.#once(() => { failures = 0; });
      this.tools = [];
      this.#endFirstTry();
      if (signal.aborted) return;
      if (!problem.retry || ++failures > limits.retries) return this.#set("failed", problem.message);
      const wait = Math.min(limits.retryMs * 2 ** (failures - 1), 60_000);
      this.#set("connecting", `${problem.message} Trying again in ${Math.ceil(wait / 1000)} s.`);
      await sleep(wait, undefined, { signal }).catch(() => {});
    }
  }

  /** Connects and stays until the connection is lost. Resolves to why it ended. */
  async #once(worked: () => void): Promise<Problem> {
    const { signal } = this.#stopped;
    const lost = Promise.withResolvers<Problem>();
    const onStop = () => lost.resolve({ message: "Stopped.", retry: false });
    signal.addEventListener("abort", onStop, { once: true });
    if (signal.aborted) onStop();
    this.#ended = lost.resolve;
    const late = setTimeout(() => lost.resolve({ message: `The server did not answer in time (${this.options.limits.connectMs / 1000} s).`, retry: true }), this.options.limits.connectMs);
    let stable: NodeJS.Timeout | undefined;
    try {
      // Read when it fails: a second attempt may have replaced the first one.
      const link = () => this.#link;
      const ready = this.#connect().then(() => {
        clearTimeout(late);
        if (this.#ended !== lost.resolve || signal.aborted) return;
        stable = setTimeout(worked, this.options.limits.stableMs);
        this.state = "ready";
        this.challenge = null;
        this.#endFirstTry();
        this.options.onChange();
      });
      ready.catch((error: unknown) => lost.resolve(this.#explain(error, link())));
      return await lost.promise;
    } finally {
      clearTimeout(late);
      clearTimeout(stable);
      signal.removeEventListener("abort", onStop);
      this.#ended = () => {};
      await this.#disconnect();
    }
  }

  /** Ends the current connection. No tool is offered from this moment on. */
  #lose(problem: Problem): void {
    if (this.state === "ready") this.state = "connecting";
    this.#ended(problem);
  }

  async #connect(): Promise<void> {
    if (this.options.config.transport === "http") return this.#open("auto");
    try {
      // Nearly all local servers know this handshake, and some end when they are asked anything else first.
      await this.#open("legacy");
    } catch (error) {
      if (!(error instanceof ProtocolError) || this.#stopped.signal.aborted) throw error;
      await this.#disconnect();
      await this.#open("auto");
    }
  }

  async #open(mode: "auto" | "legacy"): Promise<void> {
    const { config, secrets, root, limits } = this.options;
    const { signal } = this.#stopped;
    signal.throwIfAborted();
    const local = config.transport === "stdio";
    const link = config.transport === "stdio"
      ? localServer({ command: config.command, args: config.args, cwd: root, env: { ...this.options.childEnv(), ...secrets } })
      : remoteServer({ url: config.url, headers: secrets, auth: this.options.auth, onChallenge: (challenge) => { if (!hasToken(config)) this.challenge = challenge; } });
    // Of all that a server can ask of a client, only a local one gets an answer,
    // and only to this: where the project is. No sampling, no questions to the person.
    const client = new Client({ name: "khula", version: "1.0.0" }, {
      capabilities: local ? { roots: {} } : {},
      versionNegotiation: { mode },
      inputRequired: { maxRounds: 2 },
      logger: {},
      listChanged: { tools: { autoRefresh: false, debounceMs: LIST_AGAIN_MS, onChanged: () => void this.#listAgain(client) } },
    });
    if (local) client.setRequestHandler("roots/list", () => ({ roots: [{ uri: pathToFileURL(root).href, name: path.basename(root) }] }));
    client.onerror = () => {}; // What matters also ends the connection or fails a request.
    client.onclose = () => {
      // Before it is ready, a request fails as well, and says more.
      if (this.#client === client && this.state === "ready") this.#lose(this.#explain(null, link));
    };
    link.transport.onmessage = rateLimit(() => this.#lose({ message: "The server sends far too many messages.", retry: false }));
    this.#client = client;
    this.#link = link;
    await client.connect(link.transport, { timeout: limits.connectMs, signal });
    await this.#list(client);
  }

  async #disconnect(): Promise<void> {
    const [client, link] = [this.#client, this.#link];
    this.#client = null;
    this.#link = null;
    await link?.stop();
    // The transport is closed by now; this settles what is still waiting.
    await client?.close().catch(() => {});
  }

  // ---------------------------------------------------------------- tools

  async #list(client: Client): Promise<void> {
    const { config, redact, limits } = this.options;
    const tools = new Map<string, McpTool>();
    let unusable = 0;
    let more = false;
    let cursor: string | undefined;
    if (client.getServerCapabilities()?.tools) {
      for (let page = 0; ; page++) {
        const answer = await client.request(
          { method: "tools/list", ...(cursor === undefined ? {} : { params: { cursor } }) },
          pageSchema, { timeout: limits.connectMs, signal: this.#stopped.signal });
        for (const item of answer.tools) {
          if (tools.size >= MAX_TOOLS) { more = true; break; }
          const tool = readTool(item, config.name, redact);
          if (!tool || tools.has(tool.name)) unusable++;
          else tools.set(tool.name, tool);
        }
        cursor = answer.nextCursor;
        if (!cursor || more) break;
        if (tools.size >= MAX_TOOLS || page + 1 >= MAX_PAGES) { more = true; break; }
      }
    }
    if (this.#client !== client) return;
    this.tools = [...tools.values()];
    const notes = [
      more ? `Only the first ${tools.size} tools are used.` : "",
      unusable ? `${unusable} ${unusable === 1 ? "tool was" : "tools were"} left out because of a damaged, repeated or too large description.` : "",
    ];
    this.message = notes.filter(Boolean).join(" ") || undefined;
  }

  #listing = false;
  async #listAgain(client: Client): Promise<void> {
    // The first list is still on its way, or a new one is.
    if (this.state !== "ready" || this.#listing || this.#client !== client) return;
    this.#listing = true;
    try {
      await this.#list(client);
      if (this.#client === client) this.options.onChange();
    } catch (error) {
      if (this.#client === client) this.#lose(this.#explain(error, this.#link));
    } finally {
      this.#listing = false;
    }
  }

  async call(tool: McpTool, input: unknown, signal: AbortSignal): Promise<{ text: string; isError: boolean }> {
    const [client, link] = [this.#client, this.#link];
    if (this.state !== "ready" || !client) throw new CoreError("failed", `The MCP server "${tool.server}" is not connected.`);
    if (input !== undefined && (typeof input !== "object" || input === null || Array.isArray(input))) {
      throw new CoreError("bad-request", "The input must be an object.");
    }
    const { limits, redact } = this.options;
    try {
      const result = await client.callTool({ name: tool.name, arguments: (input ?? {}) as Record<string, unknown> }, {
        signal: AbortSignal.any([signal, this.#stopped.signal]),
        timeout: limits.callMs, maxTotalTimeout: limits.callTotalMs, resetTimeoutOnProgress: true, onprogress: () => {},
        // Without the output schema: compiling one from a stranger can take forever.
        toolDefinition: { name: tool.name, inputSchema: { ...tool.schema, type: "object" } },
      });
      return { text: resultText(result, redact), isError: result.isError === true };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ProtocolError) {
        return { text: `The server answered with an error: ${oneLine(redact(error.message), 2_000)}`, isError: true };
      }
      if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) {
        return { text: "The server did not answer in time. It may still be working on it.", isError: true };
      }
      if (error instanceof SdkError && NOT_THE_CONNECTION.has(error.code)) {
        return { text: `The server's answer cannot be used: ${oneLine(redact(error.message), 500)}`, isError: true };
      }
      const problem = this.#explain(error, link);
      if (this.#client === client) this.#lose(problem);
      return { text: `The connection to the MCP server failed, and it is not known whether the tool ran. ${problem.message}`, isError: true };
    }
  }

  // ------------------------------------------------------------- problems

  #set(state: McpServerState["state"], message: string): void {
    this.state = state;
    this.message = message;
    this.options.onChange();
  }

  /** In plain words, without secrets, and with as little of the server's own text as is useful. */
  #explain(error: unknown, link: ServerLink | null): Problem {
    const { config, redact } = this.options;
    if (config.transport === "stdio") {
      const ending = link?.ending();
      const said = oneLine(redact(link?.stderr() ?? "").slice(-300));
      if (ending) return { message: said ? `${ending} Its last output: ${said}` : ending, retry: ending.startsWith("The program ended") };
    } else {
      const ending = link?.ending();
      if (ending) return { message: ending, retry: false };
      const known = httpProblem(error, hasToken(config) ? "token" : this.options.auth ? "sign-in" : "none");
      if (known) return known;
    }
    if (error instanceof ProtocolError) return { message: `The server refused the connection: ${oneLine(redact(error.message))}`, retry: false };
    if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) return { message: "The server did not answer in time.", retry: true };
    if (error === null || (error instanceof SdkError && error.code === SdkErrorCode.ConnectionClosed)) return { message: "The connection was closed.", retry: true };
    return { message: "The server's answers are not valid MCP.", retry: false };
  }
}

/** The person entered a token by hand, so a sign-in is not what is missing. */
const hasToken = (config: McpServerConfig): boolean => config.secretNames.some((name) => name.toLowerCase() === "authorization");

const NOT_THE_CONNECTION = new Set<string>([
  SdkErrorCode.InvalidResult, SdkErrorCode.UnsupportedResultType, SdkErrorCode.InputRequiredRoundsExceeded, SdkErrorCode.CapabilityNotSupported,
]);

function httpProblem(error: unknown, has: "token" | "sign-in" | "none"): Problem | null {
  for (let cause = error, depth = 0; cause instanceof Error && depth < 6; cause = cause.cause, depth++) {
    const status = cause instanceof SdkHttpError ? cause.status : undefined;
    if (cause instanceof UnauthorizedError || cause instanceof InsufficientScopeError || status === 401 || status === 403) {
      return {
        retry: false,
        message: has === "token" ? "The server did not accept the secret headers."
          : status === 403 || cause instanceof InsufficientScopeError ? "The server does not allow this (HTTP 403). The account may lack a right, or the server needs a secret header."
          : has === "sign-in" ? "The server no longer accepts the sign-in. Sign in again."
          : "The server asks for a sign-in. Do that in your browser with \"Sign in\". Or, if the service gives out access tokens, add one as a secret header, such as Authorization with the value \"Bearer\" and the token.",
      };
    }
    if (status !== undefined && status >= 300 && status < 400) {
      return { message: "The server redirects to another address. Khula does not follow it, because it would send your secret headers there. If the new address is right, enter it here.", retry: false };
    }
    if (status === 404) return { message: "The server does not know this address or connection any more (HTTP 404).", retry: true };
    if (status !== undefined && status >= 400) return { message: `The server answered with an error (HTTP ${status}).`, retry: status >= 500 || status === 429 };
    const code = (cause as NodeJS.ErrnoException).code;
    if (typeof code === "string" && /^(E[A-Z]+|UND_ERR_[A-Z_]+|CERT_[A-Z_]+|[A-Z_]*CERT[A-Z_]*|ERR_(TLS|SSL)[A-Z_]*)$/.test(code) && !(cause instanceof SdkError)) {
      const text = code === "ENOTFOUND" ? "The server's name was not found."
        : code === "ECONNREFUSED" ? "Nothing answers at this address."
        : `The server could not be reached (${code}).`;
      return { message: text, retry: !/CERT|TLS|SSL/.test(code) };
    }
    if (cause instanceof TypeError && cause.message === "fetch failed" && !(cause.cause instanceof Error)) return { message: "The server could not be reached.", retry: true };
  }
  return null;
}

function readTool(item: unknown, server: string, redact: (text: string) => string): McpTool | null {
  const parsed = toolSchema.safeParse(item);
  if (!parsed.success) return null;
  const { name, description = "", inputSchema } = parsed.data;
  if (!name.isWellFormed() || redact(name) !== name) return null;
  try {
    const schema = JSON.stringify(inputSchema);
    if (schema.length > MAX_SCHEMA) return null;
    return {
      server, name,
      description: redact(description).slice(0, MAX_DESCRIPTION).toWellFormed(),
      schema: JSON.parse(redact(schema)) as Record<string, unknown>,
    };
  } catch {
    return null; // Nested too deeply.
  }
}

function rateLimit(onFlood: () => void): () => void {
  let second = 0;
  let count = 0;
  return () => {
    const now = Math.floor(Date.now() / 1000);
    if (now !== second) [second, count] = [now, 0];
    if (++count === MAX_RATE) onFlood();
  };
}
