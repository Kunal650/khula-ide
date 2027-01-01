/** One outside agent at work: a child process that speaks the Agent Client Protocol, version 1. */
import type { JSONRPCMessage } from "@modelcontextprotocol/client";
import { z } from "zod";
import { localServer } from "../mcp/stdio.ts";

/** Messages in one second. More is a flood that would keep the core busy. */
const MAX_RATE = 5_000;
/** Requests that wait for an answer of ours. */
const MAX_OPEN = 200;

/** Looser than MCP: an answer may be anything, also null. */
const messageSchema = z.object({
  jsonrpc: z.literal("2.0").optional(),
  id: z.union([z.string().max(200), z.number()]).nullish(),
  method: z.string().max(200).optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string().catch("No reason given."), data: z.unknown().optional() }).optional().catch({ code: 0, message: "No reason given.", data: undefined }),
}).refine(({ id, method }) => method !== undefined || (id !== undefined && id !== null));
type Message = z.infer<typeof messageSchema>;

/** An answer that says no. The codes are those of JSON-RPC and ACP. */
export class AcpError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}
export const AUTH_REQUIRED = -32000;
export const NOT_FOUND = -32002;
export const REFUSED = -32003;
const UNKNOWN_METHOD = -32601;
export const BAD_PARAMS = -32602;
const INTERNAL = -32603;

export interface AcpOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  redact(text: string): string;
  /** What the agent asks for. An error that is thrown goes back to it. */
  onRequest(method: string, params: unknown): Promise<unknown>;
  /** Called in the order of arrival, and before the answer to a request that came after it. */
  onNotification(method: string, params: unknown): void;
}

interface Waiting {
  resolve(result: unknown): void;
  reject(error: Error): void;
}

export class AcpConnection {
  readonly #options: AcpOptions;
  readonly #link: ReturnType<typeof localServer>;
  readonly #waiting = new Map<number, Waiting>();
  #nextId = 0;
  #open = 0;
  #closed = false;
  #second = 0;
  #inSecond = 0;

  constructor(options: AcpOptions) {
    this.#options = options;
    const { command, args, cwd, env } = options;
    this.#link = localServer({
      command, args, cwd, env, called: { it: "agent", speaks: "ACP" },
      parse: (value) => messageSchema.parse(value) as JSONRPCMessage,
    });
    this.#link.onmessage = (message) => this.#take(message as Message);
    this.#link.onclose = () => this.#end();
  }

  get closed(): boolean {
    return this.#closed;
  }

  async start(): Promise<void> {
    try {
      await this.#link.start();
    } catch {
      throw new Error(this.#ending());
    }
  }

  /** Fails when the agent says no, when it ends, and when the signal aborts. */
  request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.#closed) return reject(new Error(this.#ending()));
      if (signal?.aborted) return reject(signal.reason as Error);
      const id = this.#nextId++;
      const onAbort = (): void => settle(() => reject(signal!.reason as Error));
      const settle = (then: () => void): void => {
        this.#waiting.delete(id);
        signal?.removeEventListener("abort", onAbort);
        then();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#waiting.set(id, {
        resolve: (result) => settle(() => resolve(result)),
        reject: (error) => settle(() => reject(error)),
      });
      this.#send({ id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.#send({ method, params });
  }

  async close(): Promise<void> {
    await this.#link.stop();
    this.#end();
  }

  #send(message: Record<string, unknown>): void {
    void this.#link.send({ jsonrpc: "2.0", ...message } as JSONRPCMessage).catch(() => this.#end());
  }

  #take(message: Message): void {
    if (this.#closed) return;
    const second = Math.floor(performance.now() / 1000);
    if (second !== this.#second) { this.#second = second; this.#inSecond = 0; }
    if (++this.#inSecond > MAX_RATE) {
      this.#why = "It was ended, because it sent far too many messages.";
      return void this.close();
    }
    const { id, method, params } = message;
    if (method === undefined) {
      const waiting = typeof id === "number" ? this.#waiting.get(id) : undefined;
      if (message.error) waiting?.reject(new AcpError(message.error.code, this.#problem(message.error)));
      else waiting?.resolve(message.result);
      return;
    }
    if (id === undefined || id === null) return this.#options.onNotification(method, params);
    void this.#answer(id, method, params);
  }

  async #answer(id: string | number, method: string, params: unknown): Promise<void> {
    if (this.#open >= MAX_OPEN) return this.#send({ id, error: { code: INTERNAL, message: "Too many requests are waiting." } });
    this.#open++;
    try {
      this.#send({ id, result: await this.#options.onRequest(method, params) ?? null });
    } catch (error) {
      const code = error instanceof AcpError ? error.code : error instanceof z.ZodError ? BAD_PARAMS : INTERNAL;
      const text = error instanceof z.ZodError ? "The parameters are not as ACP says." : error instanceof Error ? error.message : "It did not work.";
      this.#send({ id, error: { code, message: text } });
    } finally {
      this.#open--;
    }
  }

  #problem({ message, data }: { message: string; data?: unknown }): string {
    const details = typeof data === "string" ? data : (data as { details?: unknown; message?: unknown } | null)?.details ?? (data as { message?: unknown } | null)?.message;
    const text = typeof details === "string" && details.trim() && !message.includes(details) ? `${inner(message)}: ${inner(details)}` : inner(message);
    return this.#options.redact(text).slice(0, 2_000);
  }

  #why: string | null = null;

  /** Why it ended, with the last words that it wrote for people. */
  #ending(): string {
    const said = this.#options.redact(this.#link.stderr()).trim().split("\n").slice(-6).join("\n").slice(-1_000);
    return `${this.#why ?? this.#link.ending() ?? "The agent has ended."}${said ? `\nIts last words: ${said}` : ""}`;
  }

  #end(): void {
    if (this.#closed) return;
    this.#closed = true;
    const error = new Error(this.#ending());
    for (const { reject } of [...this.#waiting.values()]) reject(error);
  }
}

/** Some agents pass on the answer of their model's server as it came: JSON, now and then with more JSON in it. */
export function inner(text: string, depth = 0): string {
  if (depth > 5 || !/^\s*\{/.test(text)) return text;
  try {
    const value = JSON.parse(text) as { error?: unknown; message?: unknown };
    const found = (value.error as { message?: unknown } | null | undefined)?.message ?? value.message ?? value.error;
    return typeof found === "string" && found.trim() ? inner(found, depth + 1) : text;
  } catch {
    return text;
  }
}
export const unknownMethod = (method: string): AcpError => new AcpError(UNKNOWN_METHOD, `Khula does not offer ${method.slice(0, 100)}.`);
