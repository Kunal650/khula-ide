/** Commands that an outside agent asks Khula to run. */
import { randomUUID } from "node:crypto";
import { type CommandResult, runCommand } from "../agent/command.ts";

const MAX_RUNNING = 20;
/** They end with the agent's turn in any case. */
const MAX_MS = 6 * 60 * 60_000;

export interface Terminal {
  readonly id: string;
  /** As the person saw it. */
  readonly shown: string;
  output: string;
  result: CommandResult | null;
  readonly done: Promise<CommandResult>;
  readonly limit: number | null;
  stop(): void;
}

/** One word as it has to be written for a shell. */
const word = (text: string): string => (/^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`);

/** All that decides what the command does, as a line that the person can read and that the rules are held against. */
export function shownCommand({ command, args, env, folder }: { command: string; args: string[]; env: Record<string, string>; folder: string }): string {
  return [
    ...(folder ? [`cd ${word(folder)} && `] : []),
    ...Object.entries(env).map(([name, value]) => `export ${name}=${word(value)}; `),
    args.length > 0 ? [command, ...args].map(word).join(" ") : command,
  ].join("");
}

export class Terminals {
  readonly #all = new Map<string, Terminal>();
  readonly #onChange: (terminal: Terminal) => void;

  constructor(onChange: (terminal: Terminal) => void) {
    this.#onChange = onChange;
  }

  get full(): boolean {
    return [...this.#all.values()].filter(({ result }) => !result).length >= MAX_RUNNING;
  }

  get(id: string): Terminal | undefined {
    return this.#all.get(id);
  }

  start(options: { shown: string; command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; limit: number | null; signal: AbortSignal }): Terminal {
    const { shown, command, args, cwd, env, limit, signal } = options;
    const own = new AbortController();
    const done = runCommand({
      command, ...(args.length > 0 && { args }), cwd, env, timeoutMs: MAX_MS, signal: AbortSignal.any([signal, own.signal]),
      onProgress: (output) => { terminal.output = output; this.#onChange(terminal); },
    }).then((result) => {
      terminal.output = result.output;
      terminal.result = result;
      this.#onChange(terminal);
      return result;
    });
    const terminal: Terminal = { id: randomUUID(), shown, output: "", result: null, done, limit, stop: () => own.abort() };
    this.#all.set(terminal.id, terminal);
    return terminal;
  }

  /** Ends all of them, and forgets them. */
  clear(): void {
    for (const terminal of this.#all.values()) terminal.stop();
    this.#all.clear();
  }
}

/** What fits into so many bytes, without the beginning. */
export function lastBytes(text: string, limit: number | null): { output: string; truncated: boolean } {
  const bytes = Buffer.from(text);
  if (limit === null || bytes.length <= limit) return { output: text, truncated: false };
  let from = bytes.length - limit;
  while (from < bytes.length && (bytes[from]! & 0xc0) === 0x80) from++;
  return { output: bytes.subarray(from).toString("utf8"), truncated: true };
}
