/** Changes to several files at once: a plan that a person looks at first, and carrying it out. */
import { CoreError, type FileEdits, type PlannedEdit, type TextEdit } from "../../shared/protocol.ts";
import type { Workspace } from "../interfaces.ts";

const SHOWN_AROUND = 80;
const SHOWN_EDIT = 300;

/** Where each line begins and ends. Language servers and the search split lines the same way. */
class Lines {
  readonly #text: string;
  readonly #lines: { start: number; end: number }[] = [];

  constructor(text: string) {
    this.#text = text;
    let start = 0;
    for (const { index, 0: end } of text.matchAll(/\r\n|\r|\n/g)) {
      this.#lines.push({ start, end: index });
      start = index + end.length;
    }
    this.#lines.push({ start, end: text.length });
  }

  offset({ line, column }: { line: number; column: number }): number | null {
    // Servers mean the end of the text by "the line after the last".
    if (line === this.#lines.length + 1 && column === 1) return this.#text.length;
    const found = this.#lines[line - 1];
    if (!found || column < 1) return null;
    const at = found.start + column - 1;
    return at <= found.end ? at : null;
  }

  lineAt(line: number): { start: number; end: number } {
    return this.#lines[line - 1] ?? { start: this.#text.length, end: this.#text.length };
  }
}

interface Located<E> {
  edit: E;
  from: number;
  to: number;
  lines: Lines;
}

/** In order, with offsets. Null when one does not fit the text, or two overlap. */
function locate<E extends TextEdit>(text: string, edits: readonly E[]): Located<E>[] | null {
  const lines = new Lines(text);
  const found: Located<E>[] = [];
  for (const edit of edits) {
    const from = lines.offset(edit.range.start);
    const to = lines.offset(edit.range.end);
    if (from === null || to === null || to < from) return null;
    found.push({ edit, from, to, lines });
  }
  found.sort((a, b) => a.from - b.from || a.to - b.to);
  return found.every(({ from }, i) => i === 0 || from >= found[i - 1]!.to) ? found : null;
}

const withoutMark = (content: string): string => content.replace(/^\uFEFF/, "");

/** Positions do not count a byte order mark, which stays. Null when the edits do not fit. */
export function applyEdits(content: string, edits: readonly TextEdit[]): string | null {
  const text = withoutMark(content);
  const found = locate(text, edits);
  if (!found) return null;
  let result = content.slice(0, content.length - text.length);
  let at = 0;
  for (const { edit, from, to } of found) {
    result += text.slice(at, from) + edit.newText;
    at = to;
  }
  return result + text.slice(at);
}

/** Adds what a person needs to judge each edit. Null when they do not fit the text. */
export function describe(content: string, edits: readonly TextEdit[]): PlannedEdit[] | null {
  const text = withoutMark(content);
  return locate(text, edits)?.map(({ edit: { range, newText }, from, to, lines }) => ({
    range,
    newText,
    oldText: text.slice(from, Math.min(to, from + SHOWN_EDIT)),
    lead: text.slice(Math.max(lines.lineAt(range.start.line).start, from - SHOWN_AROUND), from),
    tail: text.slice(to, Math.max(to, Math.min(lines.lineAt(range.end.line).end, to + SHOWN_AROUND))),
  })) ?? null;
}

/**
 * Checks every file before it changes the first one. A file that cannot be written
 * after that is named in the answer, and the others are changed all the same.
 */
export async function applyToFiles(
  workspace: Workspace, files: { path: string; version: string; edits: TextEdit[] }[],
): Promise<{ changed: string[]; failed: { path: string; message: string }[] }> {
  const ready: { path: string; content: string; version: string }[] = [];
  const seen = new Set<string>();
  for (const { path, version, edits } of files) {
    const file = await workspace.read(path);
    if (seen.has(file.path)) throw new CoreError("bad-request", `${file.path} is listed twice.`);
    seen.add(file.path);
    if (file.version !== version) throw new CoreError("conflict", `${file.path} was changed since the preview, so nothing was changed. Try again.`);
    const content = applyEdits(file.content, edits);
    if (content === null) throw new CoreError("bad-request", `The changes do not fit ${file.path}, so nothing was changed.`);
    ready.push({ path: file.path, content, version });
  }
  const changed: string[] = [];
  const failed: { path: string; message: string }[] = [];
  for (const { path, content, version } of ready) {
    try {
      await workspace.write(path, content, version);
      changed.push(path);
    } catch (error) {
      failed.push({ path, message: error instanceof CoreError ? error.message : "It could not be written." });
    }
  }
  return { changed, failed };
}

/**
 * Reads the files that edits are planned for. Those that cannot be edited safely,
 * such as text in another encoding, are named and left out.
 */
export async function planFiles(
  workspace: Workspace, planned: Iterable<[string, TextEdit[]]>, check: (path: string, content: string, edits: TextEdit[]) => boolean = () => true,
): Promise<{ files: FileEdits[]; skipped: string[] }> {
  const files: FileEdits[] = [];
  const skipped: string[] = [];
  for (const [path, edits] of planned) {
    const file = await workspace.read(path).catch(() => null);
    const described = file && check(path, withoutMark(file.content), edits) ? describe(file.content, edits) : null;
    if (file && described) files.push({ path: file.path, version: file.version, edits: described });
    else skipped.push(path);
  }
  return { files, skipped };
}
