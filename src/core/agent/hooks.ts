/** Runs the person's own commands after the agent changed a file, such as a formatter. */
import ignore from "ignore";
import type { EditHook } from "../../shared/protocol.ts";
import { isSecretFile } from "../../shared/secret-files.ts";
import type { ActionHost } from "./actions.ts";
import { runCommand } from "./command.ts";
import { deniedBy } from "./rules.ts";

const TIMEOUT_MS = 30_000;
const MAX_SHOWN = 3_000;

/**
 * Splits a command into a program and its arguments. There is no shell: the
 * agent chooses the names of files, and in a shell a name could be a command.
 */
export function splitCommand(command: string): string[] | null {
  const words: string[] = [];
  let word: string | null = null;
  let quote = "";
  for (const char of command) {
    if (quote) {
      if (char === quote) quote = "";
      else word += char;
    } else if (char === "\"" || char === "'") {
      quote = char;
      word ??= "";
    } else if (/\s/.test(char)) {
      if (word !== null) words.push(word);
      word = null;
    } else word = (word ?? "") + char;
  }
  if (quote) return null;
  if (word !== null) words.push(word);
  return words[0] ? words : null;
}

export function covers(hook: EditHook, file: string): boolean {
  const patterns = hook.files.split(/[,\s]+/).filter(Boolean);
  try {
    const matches = (some: string[]): boolean => ignore().add(some).ignores(file);
    // In .gitignore itself nothing below an excluded folder can be taken back.
    return matches(patterns.filter((one) => !one.startsWith("!"))) && !matches(patterns.filter((one) => one.startsWith("!")).map((one) => one.slice(1)));
  } catch {
    return false;
  }
}

/** Returns what the model should know about it: "" if all went well. */
export async function runEditHooks(host: ActionHost, file: string, absolute: string): Promise<string> {
  const told: string[] = [];
  for (const hook of host.project().hooks) {
    if (host.signal.aborted || !host.project().trusted) break;
    if (!covers(hook, file)) continue;
    const words = splitCommand(hook.command);
    const rule = deniedBy(hook.command, host.project().rules);
    if (!words || rule !== undefined) {
      await host.notice("error", `The command "${hook.command}" did not run after the edit: ${rule !== undefined ? `your rule "${rule}" denies it` : "a quote in it does not end"}.`);
      continue;
    }
    const [program, ...args] = words.map((word, i) => (i === 0 ? word : word.replaceAll("{file}", () => absolute)));
    const { output, code, ended } = await runCommand({
      command: program!, args, cwd: host.workspace().root, env: host.deps.childEnv(), timeoutMs: TIMEOUT_MS, signal: host.signal, onProgress: () => {},
    });
    const how = { exit: `exit code ${code}`, timeout: `stopped after ${TIMEOUT_MS / 1000} seconds`, stopped: "stopped by the person", failed: "it could not be started" }[ended];
    await host.ran(`After editing ${file}, your command: ${hook.command} (${how})`, { command: hook.command, file, code, ended });
    if (ended === "exit" && code === 0) continue;
    // What the program says can quote the file, and the model may not have been allowed to read it.
    const said = isSecretFile(file) || isSecretFile(absolute) ? "" : output.trim().slice(-MAX_SHOWN);
    told.push(`The person's own command after edits, \`${hook.command}\`, failed for this file (${how})${said ? `:\n${said}` : "."}`);
  }
  return told.join("\n\n");
}
