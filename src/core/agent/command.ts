import { type ChildProcess, type ChildProcessByStdio, spawn, type SpawnOptions } from "node:child_process";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import crossSpawn from "cross-spawn";

export const DEFAULT_TIMEOUT_S = 120;
export const MAX_TIMEOUT_S = 600;
const HEAD = 20_000;
const TAIL = 20_000;
/** How often the output so far is shown while the command runs. */
const PROGRESS_MS = 300;

/** Keeps the beginning and the end of a long text in bounded memory. */
export class HeadTail {
  #head = "";
  #tail = "";
  #total = 0;

  add(text: string): void {
    this.#total += text.length;
    const room = HEAD - this.#head.length;
    if (room > 0) this.#head += text.slice(0, room);
    if (text.length > room) this.#tail = (this.#tail + text.slice(Math.max(0, room))).slice(-TAIL);
  }

  toString(): string {
    const dropped = this.#total - this.#head.length - this.#tail.length;
    if (dropped <= 0) return this.#head + this.#tail;
    return `${this.#head}\n[... ${dropped} characters left out ...]\n${this.#tail}`;
  }
}

export interface CommandResult {
  output: string;
  code: number | null;
  ended: "exit" | "timeout" | "stopped" | "failed";
}

/**
 * Runs a shell command in its own process group. The whole group is killed on
 * timeout, on abort, and when the shell itself ends, so nothing is left behind.
 */
export function runCommand(opts: {
  /** For the shell, or a program when there are `args`. */
  command: string;
  args?: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal: AbortSignal;
  onProgress: (output: string) => void;
}): Promise<CommandResult> {
  return new Promise((resolve) => {
    if (opts.signal.aborted) return resolve({ output: "", code: null, ended: "stopped" });
    const output = new HeadTail();
    let ended: CommandResult["ended"] = "exit";
    let finished = false;
    let progress: NodeJS.Timeout | undefined;

    const options = {
      cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true,
    } satisfies SpawnOptions;
    // On Windows, cross-spawn finds npx.cmd and the like, and quotes the arguments for them.
    const start = process.platform === "win32" ? crossSpawn : spawn;
    const child = (opts.args ? start(opts.command, opts.args, options) : spawn(opts.command, { ...options, shell: true })) as ChildProcessByStdio<null, Readable, Readable>;

    const finish = (code: number | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(progress);
      opts.signal.removeEventListener("abort", onAbort);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ output: output.toString(), code, ended });
    };
    const kill = (why: "timeout" | "stopped") => {
      ended = why;
      killGroup(child);
      // Do not wait for a process that will not die.
      setTimeout(() => finish(null), 300);
    };
    const onAbort = () => kill("stopped");
    const timer = setTimeout(() => kill("timeout"), opts.timeoutMs);
    opts.signal.addEventListener("abort", onAbort, { once: true });

    for (const stream of [child.stdout, child.stderr]) {
      const decoder = new StringDecoder("utf8");
      stream.on("data", (chunk: Buffer) => {
        output.add(decoder.write(chunk));
        progress ??= setTimeout(() => {
          progress = undefined;
          if (!finished) opts.onProgress(output.toString());
        }, PROGRESS_MS);
      });
    }
    child.on("error", (error) => {
      output.add(error.message);
      ended = "failed";
      finish(null);
    });
    child.on("exit", (code) => {
      killGroup(child);
      // Normally "close" follows at once. A process that left the group can
      // hold the pipes open; do not wait for it.
      setTimeout(() => finish(code), 200);
    });
    child.on("close", (code) => finish(code));
  });
}

export function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
      .on("error", () => child.kill("SIGKILL"));
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // The group is already gone.
  }
}
