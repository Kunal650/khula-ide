/** Programs that go on running after the tool call that started them, such as a development server. */
import { type ChildProcess, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { CoreError, type RunningProcess } from "../../shared/protocol.ts";
import type { Launch } from "../sandbox/index.ts";
import { HeadTail, killGroup } from "./command.ts";

export const MAX_PROCESSES = 5;
/** Output that stops for this long is taken to be complete for now. */
const QUIET_MS = 700;
const POLL_MS = 50;

interface Entry {
  id: string;
  command: string;
  startedAt: string;
  child: ChildProcess;
  /** What the agent has not read yet. */
  unread: HeadTail;
  hasUnread: boolean;
  lastOutput: number;
  /** Set once it has ended, in words. */
  ended: string | null;
}

export interface Reading {
  output: string;
  /** Null while it runs. */
  ended: string | null;
}

/** The processes of one session. They end with it. */
export class Processes {
  readonly #entries = new Map<string, Entry>();
  readonly #onChange: () => void;
  #count = 0;

  constructor(onChange: () => void) {
    this.#onChange = onChange;
  }

  running(): RunningProcess[] {
    return this.#live().map(({ id, command, startedAt }) => ({ id, command, startedAt }));
  }

  /** `launch` starts the command in its own way, such as in a sandbox. `onEnd` is called once. */
  start(command: string, cwd: string, env: NodeJS.ProcessEnv, launch?: Launch, onEnd?: () => void): string {
    if (this.#live().length >= MAX_PROCESSES) {
      throw new CoreError("bad-request", `${MAX_PROCESSES} processes are running already. Stop one first.`);
    }
    const options = { cwd, stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true };
    const child = launch ? spawn(launch.program, launch.args, { ...options, env: launch.env }) : spawn(command, { ...options, env, shell: true });
    if (onEnd) child.once("error", onEnd).once("exit", onEnd);
    const entry: Entry = {
      id: `p${++this.#count}`, command, startedAt: new Date().toISOString(), child,
      unread: new HeadTail(), hasUnread: false, lastOutput: 0, ended: null,
    };
    this.#entries.set(entry.id, entry);
    const add = (text: string): void => {
      if (!text) return;
      entry.unread.add(text);
      entry.hasUnread = true;
      entry.lastOutput = Date.now();
    };
    for (const stream of [child.stdout, child.stderr]) {
      const decoder = new StringDecoder("utf8");
      stream.on("data", (chunk: Buffer) => add(decoder.write(chunk)));
    }
    const end = (how: string): void => {
      if (entry.ended !== null) return;
      entry.ended = how;
      this.#onChange();
    };
    child.on("error", (error) => {
      add(error.message);
      end("It could not be started.");
    });
    child.on("exit", (code) => {
      // Whatever the shell left in the background would have no owner.
      killGroup(child);
      // What it wrote last may still be on its way.
      setTimeout(() => {
        end(code === null ? "It was ended by a signal." : `It has ended with exit code ${code}.`);
        child.stdout.destroy();
        child.stderr.destroy();
      }, 200);
    });
    this.#onChange();
    return entry.id;
  }

  /** What is new since the last call. Waits for the first output, and then until it pauses. */
  async read(id: string, waitMs: number, signal: AbortSignal): Promise<Reading> {
    const entry = this.#get(id);
    const until = Date.now() + waitMs;
    while (entry.ended === null && !signal.aborted && Date.now() < until
      && !(entry.hasUnread && Date.now() - entry.lastOutput >= QUIET_MS)) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    const output = entry.unread.toString();
    entry.unread = new HeadTail();
    entry.hasUnread = false;
    // Read to its end: nothing more can come.
    if (entry.ended !== null) this.#entries.delete(id);
    return { output, ended: entry.ended };
  }

  /** Returns its command. */
  stop(id: string): string {
    const entry = this.#get(id);
    if (entry.ended !== null) return entry.command;
    entry.ended = "It was stopped.";
    killGroup(entry.child);
    this.#onChange();
    return entry.command;
  }

  stopAll(): void {
    for (const { id } of this.#live()) this.stop(id);
  }

  #live(): Entry[] {
    return [...this.#entries.values()].filter((entry) => entry.ended === null);
  }

  #get(id: string): Entry {
    const entry = this.#entries.get(id);
    if (!entry) throw new CoreError("not-found", `There is no process "${id}". It may have ended, or Khula was closed since: processes end with it.`);
    return entry;
  }
}
