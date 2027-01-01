import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";
import type { WebSocket as Socket } from "ws";
import { WebSocket } from "ws";
import { ClientHub } from "../../src/core/clients.ts";
import { Core } from "../../src/core/core.ts";
import type { AgentDeps, AgentService } from "../../src/core/interfaces.ts";
import { KeyRing } from "../../src/core/secrets.ts";
import { type RunningServer, type ServerOptions, startServer } from "../../src/core/server.ts";
import { StateStore } from "../../src/core/state.ts";
import type { ErrorCode, EventName, Events, Method, Methods, ResponseFrame } from "../../src/shared/protocol.ts";

/** A real folder that is removed after the test. Keys are relative paths. */
export function tempDir(files: Record<string, string> = {}): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "khula-test-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  for (const [name, content] of Object.entries(files)) put(dir, name, content);
  return dir;
}

export function put(dir: string, name: string, content: string | Uint8Array): void {
  const file = path.join(dir, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

export function initRepo(dir: string): void {
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "commit.gpgsign", "false");
}

export async function waitFor<T>(check: () => T | undefined | false | null, ms = 4_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${check.toString()}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

export function stubAgent(): { create: (deps: AgentDeps) => AgentService; deps: () => AgentDeps; shutdowns: () => number } {
  let deps: AgentDeps;
  let shutdowns = 0;
  return {
    deps: () => deps,
    shutdowns: () => shutdowns,
    create(given) {
      deps = given;
      const service = {
        shutdown: async () => { shutdowns++; },
        outsideAgentChanged: async () => {},
        "session.list": async () => [],
        "session.stop": async () => { throw new Error(`Provider said no to ${deps.secrets.get({ provider: "anthropic" })}`); },
      };
      return service as unknown as AgentService;
    },
  };
}

export async function startCore(options: { env?: NodeJS.ProcessEnv; dataDir?: string; keys?: KeyRing } & Partial<ServerOptions> = {}) {
  const dataDir = options.dataDir ?? path.join(tempDir(), "data");
  const state = await StateStore.open(dataDir);
  const keys = options.keys ?? new KeyRing({ env: options.env ?? {} });
  const hub = new ClientHub();
  const agent = stubAgent();
  const core = new Core({ state, keys, hub, createAgent: agent.create, personalSkills: [path.join(dataDir, "skills")] });
  const server = await startServer({
    core, hub, uiDir: options.uiDir ?? tempDir({ "index.html": "<!doctype html>hello" }),
    redact: (text) => keys.redact(text), authTimeoutMs: options.authTimeoutMs ?? 5_000,
  });
  onTestFinished(async () => {
    await core.shutdown();
    await server.close();
  });
  return { core, server, state, keys, dataDir, agent };
}

export class RpcError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** A client that speaks the real protocol. */
export class TestClient {
  readonly socket: Socket;
  readonly events: { event: string; data: unknown }[] = [];
  readonly frames: string[] = [];
  readonly #waiting = new Map<number, (frame: ResponseFrame) => void>();
  #id = 0;

  private constructor(socket: Socket) {
    this.socket = socket;
    socket.on("message", (data) => {
      const text = data.toString();
      this.frames.push(text);
      const frame = JSON.parse(text);
      if ("event" in frame) this.events.push(frame);
      else this.#waiting.get(frame.id)?.(frame);
    });
  }

  static async connect(server: RunningServer): Promise<TestClient> {
    const client = new TestClient(new WebSocket(`${server.origin.replace("http", "ws")}/ws`, { origin: server.origin }));
    client.socket.on("open", () => client.socket.send(JSON.stringify({ token: server.token })));
    await waitFor(() => client.events[0]?.event === "ready");
    return client;
  }

  async raw(method: string, params: unknown): Promise<unknown> {
    const id = ++this.#id;
    const frame = await new Promise<ResponseFrame>((resolve) => {
      this.#waiting.set(id, resolve);
      this.socket.send(JSON.stringify({ id, method, params }));
    });
    if (frame.ok) return frame.result;
    throw new RpcError(frame.error.code, frame.error.message);
  }

  call<K extends Method>(method: K, params: Methods[K][0]): Promise<Methods[K][1]> {
    return this.raw(method, params) as Promise<Methods[K][1]>;
  }

  of<E extends EventName>(event: E): Events[E][] {
    return this.events.filter((item) => item.event === event).map((item) => item.data as Events[E]);
  }
}
