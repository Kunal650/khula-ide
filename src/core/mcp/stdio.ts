/** A local MCP server: a child process that speaks JSON lines on stdin and stdout. */
import { type ChildProcess, type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { type JSONRPCMessage, parseJSONRPCMessage, serializeMessage, type Transport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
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
  return process.platform === "win32" ? windowsServer(options) : new PosixServer(options);
}

function tail(kept: string, chunk: Buffer): string {
  const all = kept + chunk.toString("utf8");
  // From the start of a word: half of a secret would not be recognised as one.
  return all.length <= STDERR_KEPT ? all : all.slice(-STDERR_KEPT).replace(/^\S+/, "");
}

// ---------------------------------------------------------------- Linux, macOS

/** Groups that must not outlive the core, even when it ends in a hurry. */
const groups = new Set<number>();
process.on("exit", () => {
  for (const pid of groups) signalGroup(pid, "SIGKILL");
});

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is already gone.
  }
}

/** The SDK's own transport cannot start a process group, which is needed to end npx and what it started. */
class PosixServer implements ServerLink, Transport {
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
      const child = spawn(command, args, { cwd, env, shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"] });
      this.#child = child;
      if (child.pid !== undefined) groups.add(child.pid);
      this.#exited = new Promise((done) => {
        child.on("exit", (code, signal) => {
          if (!this.#stopping) this.#ending ??= `The program ended (${signal ? `signal ${signal}` : `exit code ${code}`}).`;
          // What it leaves behind would be without a parent, and could hold the pipes open.
          if (child.pid !== undefined) signalGroup(child.pid, "SIGKILL");
          done();
          setTimeout(() => this.#close(), 100);
        });
        child.on("error", (error: NodeJS.ErrnoException) => {
          this.#ending ??= startProblem(error, command);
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
      child.stderr.on("data", (chunk: Buffer) => { this.#stderr = tail(this.#stderr, chunk); });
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
    if (child?.pid !== undefined && groups.has(child.pid)) {
      const { pid } = child;
      child.stdin.end();
      signalGroup(pid, "SIGTERM");
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([this.#exited, new Promise((done) => { timer = setTimeout(done, GRACE_MS); })]);
      clearTimeout(timer);
      signalGroup(pid, "SIGKILL");
    }
    this.#close();
  }

  #read(chunk: Buffer): void {
    let from = 0;
    while (!this.#closed) {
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
      if (child.pid !== undefined) groups.delete(child.pid);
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

// --------------------------------------------------------------------- Windows

/** The SDK finds npx.cmd and the like and quotes arguments for cmd.exe. It hides
 *  the child, except for its pid, which is enough to end the whole tree. */
function windowsServer(options: LocalOptions): ServerLink {
  const env = Object.fromEntries(Object.entries(options.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const transport = new StdioClientTransport({
    command: options.command, args: options.args, cwd: options.cwd, env, stderr: "pipe", maxBufferSize: MAX_MESSAGE,
  });
  let stderr = "";
  let ending: string | null = null;
  transport.stderr?.on("data", (chunk: Buffer) => { stderr = tail(stderr, chunk); });
  const start = transport.start.bind(transport);
  transport.start = async () => {
    try {
      await start();
    } catch (error) {
      ending = startProblem(error as NodeJS.ErrnoException, options.command);
      throw error;
    }
  };
  return {
    transport,
    stderr: () => stderr,
    ending: () => ending,
    stop: async () => {
      const { pid } = transport;
      if (pid !== null) await endTree(pid);
      await transport.close().catch(() => {});
    },
  };
}

function endTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    const killer: ChildProcess = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    killer.on("error", () => resolve());
    killer.on("exit", () => resolve());
  });
}
