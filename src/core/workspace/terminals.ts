import { randomUUID } from "node:crypto";
import type { IPty } from "node-pty";
import { CoreError } from "../../shared/protocol.ts";
import type { Client } from "../clients.ts";

const FLUSH_MS = 8;
const MAX_TERMINALS = 32;

interface Terminal {
  id: string;
  owner: Client;
  pty: IPty;
  output: string[];
  timer: NodeJS.Timeout | null;
  /** On Windows, ending a terminal twice or resizing it afterwards crashes node-pty, and the core with it. */
  ending: boolean;
}

export function userShell(env: NodeJS.ProcessEnv): { file: string; args: string[] } {
  if (process.platform === "win32") return { file: "powershell.exe", args: ["-NoLogo"] };
  // Apps started from the macOS Dock have a bare PATH until a login shell sets it.
  if (process.platform === "darwin") return { file: env.SHELL || "/bin/zsh", args: ["-l"] };
  return { file: env.SHELL || "/bin/sh", args: [] };
}

/** Each terminal belongs to the client that opened it and ends with it. */
export class Terminals {
  readonly #childEnv: () => NodeJS.ProcessEnv;
  readonly #open = new Map<string, Terminal>();

  constructor(childEnv: () => NodeJS.ProcessEnv) {
    this.#childEnv = childEnv;
  }

  async create(owner: Client, cwd: string, cols: number, rows: number, isStillAllowed: () => boolean): Promise<{ id: string }> {
    let spawn;
    try {
      // Loaded on first use: without its native part, the rest still works.
      ({ spawn } = await import("node-pty"));
    } catch {
      throw new CoreError("failed", "The terminal is not available: the node-pty module could not be loaded.");
    }
    // The project or the client may have gone while the module was loading.
    if (!isStillAllowed() || owner.closed) throw new CoreError("failed", "The project was closed.");
    if (this.#open.size >= MAX_TERMINALS) throw new CoreError("bad-request", "Too many terminals are open.");

    const env = { ...this.#childEnv(), TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "Khula" };
    const { file, args } = userShell(env);
    let pty: IPty;
    try {
      pty = spawn(file, args, { name: "xterm-256color", cwd, cols, rows, env });
    } catch {
      throw new CoreError("failed", `The shell ${file} could not be started.`);
    }
    const terminal: Terminal = { id: randomUUID(), owner, pty, output: [], timer: null, ending: false };
    this.#open.set(terminal.id, terminal);
    pty.onData((data) => {
      terminal.output.push(data);
      terminal.timer ??= setTimeout(() => this.#flush(terminal), FLUSH_MS);
    });
    pty.onExit(({ exitCode }) => {
      if (terminal.timer) clearTimeout(terminal.timer);
      this.#send(terminal);
      if (this.#open.delete(terminal.id)) owner.send("terminal.exit", { id: terminal.id, code: exitCode });
    });
    return { id: terminal.id };
  }

  write(owner: Client, id: string, data: string): void {
    this.#get(owner, id).pty.write(data);
  }

  resize(owner: Client, id: string, cols: number, rows: number): void {
    try {
      this.#get(owner, id).pty.resize(cols, rows);
    } catch (error) {
      if (error instanceof CoreError) throw error; // Otherwise it is just exiting.
    }
  }

  close(owner: Client, id: string): void {
    this.#kill(this.#get(owner, id));
  }

  /** Ends the terminals of one client, or all of them. */
  killAll(owner?: Client): void {
    for (const terminal of [...this.#open.values()]) {
      if (!owner || terminal.owner === owner) this.#kill(terminal);
    }
  }

  #get(owner: Client, id: string): Terminal {
    const terminal = this.#open.get(id);
    if (!terminal || terminal.owner !== owner || terminal.ending) throw new CoreError("not-found", "This terminal is closed.");
    return terminal;
  }

  #kill(terminal: Terminal): void {
    if (terminal.ending) return;
    terminal.ending = true;
    try {
      // onExit reports the end to the client. A paused one would never get there.
      terminal.pty.resume();
      terminal.pty.kill();
    } catch {
      // It had already ended.
    }
  }

  #flush(terminal: Terminal): void {
    terminal.timer = null;
    // A program that prints faster than the client reads has to wait.
    if (terminal.owner.congested()) {
      terminal.pty.pause();
      terminal.timer = setTimeout(() => this.#flush(terminal), 50);
      return;
    }
    this.#send(terminal);
    terminal.pty.resume();
  }

  #send(terminal: Terminal): void {
    if (terminal.output.length === 0) return;
    const data = terminal.output.join("");
    terminal.output = [];
    terminal.owner.send("terminal.data", { id: terminal.id, data });
  }
}
