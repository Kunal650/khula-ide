/**
 * What the window knows from the language servers, and what they know of the open
 * files. Free of Monaco itself, so that the status bar can use it from the start.
 */
import type { editor as Editor } from "monaco-editor";
import type { Diagnostic, LanguageServerId, LanguageServerStatus, Method, Methods } from "../../shared/protocol.ts";
import { projectSwitched, reconnected, store } from "../state.ts";
import { rpc } from "./rpc.ts";
import { Store } from "./store.ts";

/** Quick typing is sent as one change. */
const CHANGE_DELAY_MS = 200;
/** The core does not pass larger files on. */
const MAX_LENGTH = 2_000_000;

export const SERVER_OF: Readonly<Record<string, LanguageServerId>> = {
  typescript: "typescript", javascript: "typescript", python: "python",
};
export const SERVER_NAMES: Record<LanguageServerId, string> = { typescript: "TypeScript", python: "Python" };

interface LanguageState {
  servers: Readonly<Record<LanguageServerId, LanguageServerStatus>>;
  /** By path. A file without an entry has no problems, or nobody looked. */
  diagnostics: ReadonlyMap<string, Diagnostic[]>;
}

const OFF: LanguageState["servers"] = {
  typescript: { server: "typescript", state: "off" }, python: { server: "python", state: "off" },
};
export const languages = new Store<LanguageState>({ servers: OFF, diagnostics: new Map() });

/** Whether a server is in charge. If not, Monaco's own checks of single files are. */
export const isServed = (server: LanguageServerId): boolean =>
  (store.state.project?.trusted ?? false) && languages.state.servers[server].state !== "failed";

interface Doc {
  path: string;
  model: Editor.ITextModel;
  server: LanguageServerId;
  /** The version that the core has; null when the file is not open there. */
  sent: number | null;
  timer?: ReturnType<typeof setTimeout>;
}
const docs = new Map<string, Doc>();

/** Keeps the core informed about an open file until its model is disposed. */
export function follow(path: string, model: Editor.ITextModel): void {
  const server = SERVER_OF[model.getLanguageId()];
  if (!server) return;
  const doc: Doc = { path, model, server, sent: null };
  docs.set(path, doc);
  model.onDidChangeContent(() => {
    clearTimeout(doc.timer);
    doc.timer = setTimeout(() => flush(doc), CHANGE_DELAY_MS);
  });
  model.onWillDispose(() => {
    clearTimeout(doc.timer);
    if (docs.get(path) !== doc) return;
    docs.delete(path);
    withdraw(doc);
  });
  flush(doc);
}

function withdraw(doc: Doc): void {
  if (doc.sent !== null) rpc.call("lsp.close", { path: doc.path }).catch(() => {});
  doc.sent = null;
}

function flush(doc: Doc): void {
  clearTimeout(doc.timer);
  if (!rpc.ready || !store.state.project?.trusted) return;
  const version = doc.model.getVersionId();
  if (doc.sent === version) return;
  if (doc.model.getValueLength() > MAX_LENGTH) return withdraw(doc);
  const method = doc.sent === null ? "lsp.open" : "lsp.change";
  doc.sent = version;
  rpc.call(method, { path: doc.path, content: doc.model.getValue() }).catch(() => {});
}

/** The core has the text on screen after this. False when no server looks after the file. */
export function sendNow(path: string): boolean {
  const doc = docs.get(path);
  if (!doc || !isServed(doc.server)) return false;
  flush(doc);
  return doc.sent !== null;
}

type Question = Extract<Method, "lsp.completion" | "lsp.hover" | "lsp.definition" | "lsp.references" | "lsp.signature">;

/** Asks about a place in an open file. Undefined when there is no server for it, or no answer. */
export async function ask<M extends Question>(method: M, model: Editor.ITextModel, params: Omit<Methods[M][0], "path">): Promise<Methods[M][1] | undefined> {
  const doc = [...docs.values()].find((other) => other.model === model);
  if (!doc || !isServed(doc.server)) return undefined;
  flush(doc); // The answer must be about the text on screen.
  if (doc.sent === null) return undefined;
  try {
    return await rpc.call(method, { ...params, path: doc.path } as unknown as Methods[M][0]);
  } catch {
    return undefined; // The status bar shows when a server is in trouble.
  }
}

/** Starts over: this window is new to the core, or the project or its trust changed. */
async function resync(): Promise<void> {
  for (const doc of docs.values()) doc.sent = null;
  languages.set({ servers: OFF, diagnostics: new Map() });
  const root = store.state.project?.root;
  if (!store.state.project?.trusted) return;
  for (const doc of docs.values()) flush(doc);
  const servers = await rpc.call("lsp.status", {}).catch(() => []);
  if (store.state.project?.root !== root || !store.state.project.trusted) return;
  languages.set({ servers: { ...languages.state.servers, ...Object.fromEntries(servers.map((status) => [status.server, status])) } });
}

rpc.on("lsp.status", (status) => {
  if (Object.hasOwn(OFF, status.server)) languages.set({ servers: { ...languages.state.servers, [status.server]: status } });
});
rpc.on("lsp.diagnostics", ({ path, items }) => {
  if (!store.state.project?.trusted) return;
  const diagnostics = new Map(languages.state.diagnostics);
  if (items.length) diagnostics.set(path, items); else diagnostics.delete(path);
  languages.set({ diagnostics });
});
projectSwitched.on(() => void resync());
reconnected.on(() => void resync());
let trusted = false;
store.watch((s) => [s.project?.trusted ?? false], (now) => {
  if (now !== trusted) void resync();
  trusted = now;
});

export interface Problem extends Diagnostic { path: string }

/** Everything but hints, the worst first, and `first` before other files. */
export function problems(first: string | null): Problem[] {
  const order = { error: 0, warning: 1, info: 2, hint: 3 };
  return [...languages.state.diagnostics]
    .flatMap(([path, items]) => items.filter((item) => item.severity !== "hint").map((item) => ({ ...item, path })))
    .sort((a, b) => order[a.severity] - order[b.severity] || Number(b.path === first) - Number(a.path === first)
      || a.path.localeCompare(b.path) || a.range.start.line - b.range.start.line);
}
