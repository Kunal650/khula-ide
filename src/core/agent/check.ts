/** Tells the model which errors its edit brought, by asking the language server and not by running a command. */
import type { Diagnostic } from "../../shared/protocol.ts";
import { holdsPrivateKey, isSecretFile } from "../../shared/secret-files.ts";
import type { ActionHost, Outcome } from "./actions.ts";

/** An edit waits this long at most, once before and once after it is saved. */
const EDIT_TIMEOUT_MS = 8_000;
const CHECK_TIMEOUT_MS = 30_000;
const MAX_SHOWN = 20;
const MAX_MESSAGE = 600;

export interface EditCheck {
  /** Call after saving, with the text that is in the file now. Text for the end of the tool result, or "". */
  written(now: string): Promise<string>;
  end(): void;
}

const NONE: EditCheck = { written: async () => "", end: () => {} };

/** Notes the errors of the file as it is, to tell them from those of the edit. Never fails. */
export async function checkEdit(
  host: ActionHost, file: string, absolute: string, before: string | null, after: string,
): Promise<EditCheck> {
  // An error message can quote the file, and the model may not have been allowed to read it.
  if (isSecretFile(file) || isSecretFile(absolute) || holdsPrivateKey(before ?? "") || holdsPrivateKey(after)) return NONE;
  let check: ReturnType<ActionHost["deps"]["checkFile"]> = null;
  const opts = { signal: host.signal, timeoutMs: EDIT_TIMEOUT_MS };
  try {
    check = host.deps.checkFile(file);
    if (!check) return NONE;
    const { errors, end } = check;
    const old = before === null ? [] : await errors(before, opts);
    return {
      end,
      written: async (text) => {
        const now = await errors(text, { ...opts, written: true }).catch(() => null);
        if (!now) return "";
        const found = old ? added(old, now) : now;
        if (found.length === 0) return "";
        return `\n\n${old ? "This edit brought new errors into the file" : "The file has these errors now; some may be older than this edit"}, says the language server:\n${listed(found)}`;
      },
    };
  } catch {
    check?.end();
    return NONE;
  }
}

export async function checkNow(host: ActionHost, input: string): Promise<Outcome> {
  const workspace = host.workspace();
  const { relative: file, absolute } = await workspace.resolve(input);
  const secret: Outcome = { status: "error", output: `${file} may hold passwords or keys, and errors can quote it, so it is not checked.` };
  if (isSecretFile(file) || isSecretFile(absolute)) return secret;
  if (!host.project().trusted) return { status: "error", output: "Language support is off, because the person has not marked this project as trusted." };
  const { content } = await workspace.read(file);
  if (holdsPrivateKey(content)) return secret;
  const check = host.deps.checkFile(file);
  if (!check) return { status: "error", output: `There is no language support for ${file} now. It covers TypeScript, JavaScript, Python, and the languages that the person added in Settings.` };
  try {
    const errors = await check.errors(content, { signal: host.signal, timeoutMs: CHECK_TIMEOUT_MS });
    if (!errors) return { status: "error", output: `The language server gave no answer about ${file}. This says nothing about the file.` };
    return { status: "done", output: errors.length > 0 ? listed(errors) : `No errors found in ${file}.` };
  } finally {
    check.end();
  }
}

/** Errors that were not there before. Their lines may have moved, so only the message counts. */
export function added(before: Diagnostic[], now: Diagnostic[]): Diagnostic[] {
  const key = (item: Diagnostic): string => `${item.code ?? ""}\0${item.message}`;
  const left = new Map<string, number>();
  for (const item of before) left.set(key(item), (left.get(key(item)) ?? 0) + 1);
  return now.filter((item) => {
    const count = left.get(key(item)) ?? 0;
    left.set(key(item), count - 1);
    return count <= 0;
  });
}

function listed(items: Diagnostic[]): string {
  const lines = items.slice(0, MAX_SHOWN).map(({ range: { start }, code, message }) =>
    `line ${start.line}, column ${start.column}: ${message.length > MAX_MESSAGE ? `${message.slice(0, MAX_MESSAGE)}\u2026` : message}${code ? ` (${code})` : ""}`);
  if (items.length > MAX_SHOWN) lines.push(`[and ${items.length - MAX_SHOWN} more]`);
  return lines.join("\n");
}
