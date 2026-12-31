/** A local MCP server: a child process that speaks JSON lines on stdin and stdout. */
import { type ChildProcessByStdio, spawn, spawnSync } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { type JSONRPCMessage, parseJSONRPCMessage, serializeMessage, type Transport } from "@modelcontextprotocol/client";
import crossSpawn from "cross-spawn";
import { MAX_MESSAGE, type ServerLink } from "./link.ts";

/** Output between two messages that is not a message, such as stray logging. */
const MAX_JUNK = 256 * 1024;
const STDERR_KEPT = 4_000;
/** Time to end in good order before it is killed. */
const GRACE_MS = 400;

export interface LocalOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export function localServer(options: LocalOptions): ServerLink {
  return new LocalServer(options);
}

function tail(kept: string, chunk: Buffer): string {
  const all = kept + chunk.toString("utf8");
  // From the start of a word: half of a secret would not be recognised as one.
  return all.length <= STDERR_KEPT ? all : all.slice(-STDERR_KEPT).replace(/^\S+/, "");
}

const WINDOWS = process.platform === "win32";

/** Servers that must not outlive the core, even when it ends in a hurry. */
const running = new Set<number>();
process.on("exit", () => {
  for (const pid of running) {
    if (WINDOWS) spawnSync("taskkill", taskkill(pid), { stdio: "ignore", windowsHide: true });
    else signalGroup(pid, "SIGKILL");
  }
});

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is already gone.
  }
}

const taskkill = (pid: number) => ["/pid", String(pid), "/T", "/F"];

/** Windows has no process groups, and finds children only while their parent runs: end all at once. */
function endTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    spawn("taskkill", taskkill(pid), { stdio: "ignore", windowsHide: true })
      .on("error", () => resolve())
      .on("exit", () => resolve());
  });
}

/**
 * The SDK's own transport cannot end npx together with what it started, and a
 * server that floods it keeps the core busy.
 */
class LocalServer implements ServerLink, Transport {
  readonly transport: Transport = this;
  readonly #options: LocalOptions;
  #child: ChildProcessByStdio<Writable, Readable, Readable> | null = null;
  #exited: Promise<void> = Promise.resolve();
  #stderr = "";
  #ending: string | null = null;
  /** The line that has not ended yet. */
  #line: Buffer[] = [];
  #lineSize = 0;
  #junk = 0;
  #closed = false;
  #stopping = false;

  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  constructor(options: LocalOptions) {
    this.#options = options;
  }

  stderr(): string {
    return this.#stderr;
  }

  ending(): string | null {
    return this.#ending;
  }

  start(): Promise<void> {
    if (this.#child || this.#closed) return Promise.reject(new Error("The server was already started."));
    const { command, args, cwd, env } = this.#options;
    return new Promise((resolve, reject) => {
      // On Windows this finds npx.cmd and the like, and quotes their arguments for cmd.exe.
      const start = WINDOWS ? crossSpawn : spawn;
      const child = start(command, args, {
        cwd, env, shell: false, detached: !WINDOWS, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      }) as ChildProcessByStdio<Writable, Readable, Readable>;
      this.#child = child;
      if (child.pid !== undefined) running.add(child.pid);
      this.#exited = new Promise((done) => {
        child.on("exit", (code, signal) => {
          if (!this.#stopping) this.#ending ??= `The program ended (${signal ? `signal ${signal}` : `exit code ${code}`}).`;
          // What it leaves behind would be without a parent, and could hold the pipes open.
          if (child.pid !== undefined && !WINDOWS) signalGroup(child.pid, "SIGKILL");
          done();
          setTimeout(() => this.#close(), 100);
        });
        child.on("error", (error: NodeJS.ErrnoException) => {
          this.#ending ??= startProblem(error, command);
          this.#stderr = ""; // On Windows, cmd.exe says the same in its own words.
          done();
          reject(error);
          this.#close();
        });
      });
      child.on("spawn", resolve);
      child.on("close", () => this.#close());
      child.stdin.on("error", (error) => this.onerror?.(error));
      child.stdout.on("error", (error) => this.onerror?.(error));
      child.stderr.on("error", () => {});
      child.stdout.on("data", (chunk: Buffer) => this.#read(chunk));
      child.stderr.on("data", (chunk: Buffer) => { if (!this.#closed) this.#stderr = tail(this.#stderr, chunk); });
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const stdin = this.#child?.stdin;
    if (!stdin?.writable || this.#closed) throw new Error("The server is not running.");
    if (stdin.writableLength > MAX_MESSAGE) return this.#giveUp("The server does not read what it is sent.");
    stdin.write(serializeMessage(message));
  }

  async close(): Promise<void> {
    await this.stop();
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    const child = this.#child;
    // A flood would keep the core too busy to notice that the server has ended.
    child?.stdout.destroy();
    child?.stderr.destroy();
    if (child?.pid !== undefined && running.has(child.pid)) {
      const { pid } = child;
      child.stdin.end();
      if (WINDOWS) await endTree(pid);
      else signalGroup(pid, "SIGTERM");
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([this.#exited, new Promise((done) => { timer = setTimeout(done, GRACE_MS); })]);
      clearTimeout(timer);
      if (!WINDOWS) signalGroup(pid, "SIGKILL");
    }
    this.#close();
  }

  #read(chunk: Buffer): void {
    let from = 0;
    while (!this.#closed && !this.#stopping) {
      const end = chunk.indexOf(0x0a, from);
      const part = chunk.subarray(from, end < 0 ? undefined : end);
      this.#line.push(part);
      this.#lineSize += part.length;
      if (this.#lineSize > MAX_MESSAGE) return this.#giveUp("The server sent a message that is too large.");
      if (end < 0) return;
      const line = this.#line.length === 1 ? part : Buffer.concat(this.#line);
      this.#line = [];
      this.#lineSize = 0;
      from = end + 1;
      this.#take(line);
    }
  }

  #take(line: Buffer): void {
    // Anything else on stdout is a program that logs in the wrong place.
    if (line[0] === 0x7b) {
      let message: JSONRPCMessage | undefined;
      try {
        message = parseJSONRPCMessage(JSON.parse(line.toString("utf8")));
      } catch {
        this.#junk += 2_000; // Costs more to look at than a line of text.
      }
      if (message) {
        this.#junk = 0;
        try {
          this.onmessage?.(message);
        } catch (error) {
          this.onerror?.(error instanceof Error ? error : new Error(String(error)));
        }
        return;
      }
    }
    this.#junk += line.length + 1;
    if (this.#junk > MAX_JUNK) this.#giveUp("The program sends output that is not MCP.");
  }

  #giveUp(reason: string): void {
    this.#ending ??= reason;
    void this.stop();
  }

  #close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const child = this.#child;
    if (child) {
      if (child.pid !== undefined) running.delete(child.pid);
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    }
    this.#line = [];
    this.onclose?.();
  }
}

function startProblem(error: NodeJS.ErrnoException, command: string): string {
  if (error.code === "ENOENT") return `"${command}" was not found. Check that it is installed and on your PATH.`;
  if (error.code === "EACCES") return `"${command}" may not be run: it is not an executable program.`;
  return `The program could not be started (${error.code ?? "unknown error"}).`;
}
