import type { AgentMode } from "../shared/protocol.ts";

export const USAGE = `Usage: khula run [options] "task"

Gives Khula's agent a task in this folder. It asks here before it edits, runs or
sends anything, by the same rules and trust as in the window.

  --folder <path>   the project folder (default: the current one)
  --mode <mode>     ask (default), plan, or auto-edit
  --agent <name>    use another agent that was added in Khula's settings
  --continue        go on with the latest session of this folder
  -                 as the task: read it from the standard input
  --version, --help

What the agent says goes to the standard output, everything else to the error
output. Without a terminal nobody can answer, so what needs a yes is denied.
Exit code: 0 finished, 1 failed or stopped, 2 wrong use, 3 finished, but
something was denied because nobody could answer.

The model and the rules are those of Khula's settings. A key can also come from
ANTHROPIC_API_KEY, or from OPENAI_API_KEY with OPENAI_BASE_URL.`;

export interface RunArgs {
  task: string;
  folder: string;
  mode: AgentMode;
  resume: boolean;
  /** An outside agent. */
  agent?: string;
}

export class UsageError extends Error {}

export function parseArgs(args: readonly string[]): RunArgs | "help" | "version" {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) return "help";
  if (args[0] === "--version") return "version";
  if (args[0] !== "run") throw new UsageError(`Unknown command ${JSON.stringify(args[0])}. The command is: khula run "task"`);
  const result: RunArgs = { task: "", folder: ".", mode: "ask", resume: false };
  const words: string[] = [];
  let options = true;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    const [name, inline] = /^(--[a-z]+)=(.*)$/s.exec(arg)?.slice(1) ?? [arg];
    const value = (): string => {
      const found = inline ?? args[++i];
      if (!found) throw new UsageError(`${name} needs a value.`);
      return found;
    };
    if (!options || !arg.startsWith("-") || arg === "-") words.push(arg);
    else if (arg === "--") options = false;
    else if (name === "--folder") result.folder = value();
    else if (name === "--agent") result.agent = value();
    else if (name === "--mode") {
      const mode = value();
      if (mode !== "ask" && mode !== "plan" && mode !== "auto-edit") throw new UsageError("The mode is ask, plan or auto-edit.");
      result.mode = mode;
    } else if (arg === "--continue") result.resume = true;
    else throw new UsageError(`Unknown option ${arg}.`);
  }
  if (words.length === 0) throw new UsageError("Say what the agent should do, as in: khula run \"fix the failing test\"");
  // Several words without quotes are most likely one task, but could also be a mistyped option.
  if (words.length > 1) throw new UsageError("Put the task in quotes, as in: khula run \"fix the failing test\"");
  if (result.agent && result.resume) throw new UsageError("A session goes on with the agent it began with. Leave out --agent or --continue.");
  if (result.mode === "plan" && result.agent) throw new UsageError("Plan mode works only with Khula's own agent.");
  result.task = words[0]!;
  return result;
}
