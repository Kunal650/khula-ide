/**
 * Turns what a server sends into the types of the protocol. Servers read untrusted
 * projects and may be wrong or broken, so nothing about the input is assumed.
 */
import type { CompletionItem, Diagnostic, Location, Position, Range, SignatureHelp, TextEdit } from "../../shared/protocol.ts";
import type { Uris } from "./uris.ts";

const MAX_LABEL = 500;
const MAX_DETAIL = 2_000;
const MAX_MARKDOWN = 20_000;
const MAX_EDIT = 100_000;
const MAX_WORKSPACE_EDITS = 10_000;
export const MAX_DIAGNOSTICS = 1_000;
export const MAX_LOCATIONS = 2_000;

type Obj = Record<string, unknown>;
export const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
export const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}\u2026` : text);
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

function toPosition(value: unknown): Position | null {
  if (!isObj(value) || !count(value.line) || !count(value.character)) return null;
  return { line: value.line + 1, column: value.character + 1 };
}

export function toRange(value: unknown): Range | null {
  if (!isObj(value)) return null;
  const start = toPosition(value.start);
  const end = toPosition(value.end);
  return start && end ? { start, end } : null;
}

/** Markdown from any of the four shapes that LSP allows. */
function toMarkdown(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(toMarkdown).filter(Boolean).join("\n\n");
  if (!isObj(value) || typeof value.value !== "string") return "";
  if (value.kind === "plaintext") return value.value.replace(/[\\`*_{}[\]()#+\-.!<>|~]/g, "\\$&");
  if (typeof value.language === "string") {
    const fence = "`".repeat(Math.max(3, ...[...value.value.matchAll(/`+/g)].map(([run]) => run.length + 1)));
    return `${fence}${value.language.replace(/\W/g, "")}\n${value.value}\n${fence}`;
  }
  return value.value;
}

/** Links to files on this computer lead nowhere in the window: only their text stays. */
const cleanMarkdown = (value: unknown): string =>
  cut(toMarkdown(value), MAX_MARKDOWN).replace(/\[([^\][]*)\]\(<?file:[^)\s]*\)/gi, "$1").trim();

export function toHover(value: unknown): { markdown: string; range?: Range } | null {
  if (!isObj(value)) return null;
  const markdown = cleanMarkdown(value.contents);
  if (!markdown) return null;
  const range = toRange(value.range);
  return { markdown, ...(range && { range }) };
}

/** Accepts Location, Location[] and LocationLink[]. Places outside the project are left out. */
export function toLocations(value: unknown, uris: Uris): Location[] {
  const found = new Map<string, Location>();
  for (const item of Array.isArray(value) ? value : [value]) {
    if (!isObj(item)) continue;
    const path = uris.toPath(item.targetUri ?? item.uri);
    const range = toRange(item.targetSelectionRange ?? item.range);
    if (path === null || !range) continue;
    found.set(`${range.start.line}:${range.start.column}:${range.end.line}:${range.end.column}:${path}`, { path, range });
    if (found.size >= MAX_LOCATIONS) break;
  }
  return [...found.values()];
}

const SEVERITIES = ["error", "warning", "info", "hint"] as const;

export function toDiagnostics(value: unknown): Diagnostic[] {
  const found: Diagnostic[] = [];
  for (const item of list(value)) {
    const range = isObj(item) ? toRange(item.range) : null;
    if (!isObj(item) || !range) continue;
    // Newer versions of LSP also allow markup here.
    const message = isObj(item.message) ? item.message.value : item.message;
    if (typeof message !== "string") continue;
    found.push({
      range,
      severity: SEVERITIES[Number(item.severity) - 1] ?? "error",
      message: cut(message, MAX_DETAIL),
      ...(typeof item.source === "string" && item.source && { source: cut(item.source, 50) }),
      ...((typeof item.code === "string" || typeof item.code === "number") && { code: cut(String(item.code), 100) }),
    });
  }
  // The worst ones survive the limit.
  return found
    .sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity))
    .slice(0, MAX_DIAGNOSTICS)
    .sort((a, b) => a.range.start.line - b.range.start.line || a.range.start.column - b.range.start.column);
}

/**
 * The edits of a whole project by file, or null when a part is unusable or outside
 * the project: half a change would break the program.
 */
export function toWorkspaceEdit(value: unknown, uris: Uris): Map<string, TextEdit[]> | null {
  if (!isObj(value)) return null;
  const parts: [unknown, unknown][] = Array.isArray(value.documentChanges)
    // Without "edits" it creates, moves or deletes a file.
    ? value.documentChanges.map((item) => (isObj(item) && isObj(item.textDocument) ? [item.textDocument.uri, item.edits] : [null, null]))
    : isObj(value.changes) ? Object.entries(value.changes) : [];
  const found = new Map<string, TextEdit[]>();
  let count = 0;
  for (const [uri, raw] of parts) {
    const path = uris.toPath(uri);
    if (path === null || !Array.isArray(raw)) return null;
    const edits = raw.map(toEdit);
    if (!edits.every((edit) => edit !== null) || (count += edits.length) > MAX_WORKSPACE_EDITS) return null;
    if (edits.length > 0) found.set(path, [...found.get(path) ?? [], ...edits]);
  }
  return found;
}

/** All edits of one text, or null when one is unusable. */
export function toTextEdits(value: unknown): TextEdit[] | null {
  const edits = list(value).map(toEdit);
  return edits.every((edit) => edit !== null) ? edits : null;
}

function toEdit(value: unknown): TextEdit | null {
  if (!isObj(value) || typeof value.newText !== "string" || value.newText.length > MAX_EDIT) return null;
  // An InsertReplaceEdit has two ranges: "insert" keeps what is after the cursor.
  const range = toRange(value.range ?? value.insert);
  return range && { range, newText: value.newText };
}

/** Null when a part is unusable: half an edit would damage the file. */
function toEdits(value: unknown): TextEdit[] | null {
  const items = list(value);
  if (items.length > 100) return null;
  const edits = items.map(toEdit);
  return edits.every((edit) => edit !== null) ? edits : null;
}

export interface CompletionDefaults {
  range: unknown;
  format: unknown;
}

export function completionDefaults(value: unknown): CompletionDefaults {
  const defaults = isObj(value) && isObj(value.itemDefaults) ? value.itemDefaults : {};
  const { editRange } = defaults;
  return { range: isObj(editRange) && "insert" in editRange ? editRange.insert : editRange, format: defaults.insertTextFormat };
}

export function toCompletion(item: Obj, defaults: CompletionDefaults, at: Position): CompletionItem | null {
  const { label } = item;
  if (typeof label !== "string" || !label || label.length > MAX_LABEL) return null;
  const edit = item.textEdit === undefined ? null : toEdit(item.textEdit);
  if (item.textEdit !== undefined && !edit) return null;
  const text = [edit?.newText, item.textEditText, item.insertText, label].find((part) => typeof part === "string") as string;
  const range = edit?.range ?? toRange(defaults.range);
  // An editor can only replace text on the line of the cursor, around the cursor.
  if (text.length > MAX_EDIT || (range && !(range.start.line === at.line && range.end.line === at.line
    && range.start.column <= at.column && range.end.column >= at.column))) return null;
  const additional = toEdits(item.additionalTextEdits);
  if (!additional) return null;
  const from = isObj(item.labelDetails) ? item.labelDetails.description : undefined;
  const detail = [item.detail, from].find((part) => typeof part === "string" && part) as string | undefined;
  const documentation = cleanMarkdown(item.documentation);
  return {
    label,
    kind: count(item.kind) && item.kind >= 1 && item.kind <= 25 ? item.kind : 1,
    insertText: text,
    isSnippet: (item.insertTextFormat ?? defaults.format) === 2,
    ...(detail && { detail: cut(detail, MAX_DETAIL) }),
    ...(documentation && { documentation }),
    ...(range && { range }),
    ...(typeof item.sortText === "string" && { sortText: cut(item.sortText, MAX_LABEL) }),
    ...(typeof item.filterText === "string" && { filterText: cut(item.filterText, MAX_LABEL) }),
    ...(additional.length > 0 && { additionalEdits: additional }),
  };
}

export function toSignatureHelp(value: unknown): SignatureHelp | null {
  if (!isObj(value)) return null;
  const raw = list(value.signatures).slice(0, 50).filter(isObj).filter((item) => typeof item.label === "string");
  if (raw.length === 0) return null;
  const signatures = raw.map((item) => {
    const label = item.label as string;
    const documentation = cleanMarkdown(item.documentation);
    const parameters = list(item.parameters).slice(0, 100).map((parameter) => {
      const name = isObj(parameter) ? parameter.label : undefined;
      if (typeof name === "string") return { label: cut(name, MAX_DETAIL) };
      const [start, end] = list(name);
      return { label: count(start) && count(end) ? cut(label.slice(start, end), MAX_DETAIL) : "" };
    });
    return { label: cut(label, MAX_DETAIL), ...(documentation && { documentation }), parameters };
  });
  const activeSignature = count(value.activeSignature) && value.activeSignature < raw.length ? value.activeSignature : 0;
  const active = raw[activeSignature]!.activeParameter ?? value.activeParameter;
  return { signatures, activeSignature, activeParameter: count(active) ? active : 0 };
}
