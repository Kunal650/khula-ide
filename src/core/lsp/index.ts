import { lstat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  type CompletionItem, CoreError, type Diagnostic, type LanguageServerConfig, type LanguageServerId, type LanguageServerStatus,
  type Location, type Position, type Range, type SignatureHelp, type TextEdit,
} from "../../shared/protocol.ts";
import type { Client } from "../clients.ts";
import type { Emit, TypeCheck } from "../interfaces.ts";
import { applyEdits } from "../workspace/edits.ts";
import { completions, typedBefore } from "./completion.ts";
import { isObj, toDiagnostics, toHover, toLocations, toSignatureHelp, toTextEdits, toWorkspaceEdit } from "./convert.ts";
import { languageOf } from "./languages.ts";
import { LanguageServer, SERVER_LIMITS, titleOf, type ServerLimits, type ServerOptions } from "./server.ts";
import { Uris } from "./uris.ts";

/** Larger files are open in the editor, but language servers do not get them. */
const MAX_TEXT = 2_000_000;
/** With more changes at once, starting the server again is quicker. */
const MAX_CHANGES = 500;
const MAX_KNOWN = 50_000;
/** For this many files of one server, diagnostics are kept. */
const MAX_REPORTED = 2_000;
const PULL_DELAY_MS = 120;
const PULL_RETRY_MS = 500;
const MAX_PULL_RETRIES = 10;
const CHECK_RETRY_MS = 200;
/** After this many checks in a row without an answer in time, the agent works without them for a while. */
const MAX_MISSED_CHECKS = 2;
const CHECK_PAUSE_MS = 120_000;

const BUILT_IN: LanguageServerId[] = ["typescript", "python"];
/** After one of these changed, installed packages did too, which the watcher does not see on Linux. */
const LOCK_FILES = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/;
/** Source files, their settings, and names that may be folders. Not the log of some program. */
const RELEVANT = /(\.([cm]?[jt]sx?|json|pyi?|pyw|toml|cfg|ini|mod|work|gradle|xml|csproj|cmake)|(^|\/)[^./]+)$/i;

export interface Timeouts {
  completion: number;
  resolve: number;
  hover: number;
  definition: number;
  references: number;
  diagnostics: number;
}
const TIMEOUTS: Timeouts = {
  completion: 10_000, resolve: 400, hover: 10_000, definition: 15_000, references: 30_000, diagnostics: 60_000,
};

export interface LanguageServiceOptions {
  /** A real path. */
  root: string;
  /** Checks a path from a client and makes it relative to the root. */
  normalise: (path: string) => string;
  emit: Emit;
  childEnv: () => NodeJS.ProcessEnv;
  /** Those that the person added. */
  own?: readonly LanguageServerConfig[];
  find?: ServerOptions["find"];
  limits?: Partial<ServerLimits>;
  timeouts?: Partial<Timeouts>;
}

interface Document {
  path: string;
  language: string;
  version: number;
  text: string;
  /** The text as each client last sent it; the newest is at the end. */
  clients: Map<Client, string>;
  /** Whether the server has it now. */
  sent: boolean;
  retries: number;
}

/** What belongs to one server: its documents, and what it says about files. */
interface Side {
  server: LanguageServer;
  documents: Map<string, Document>;
  pushed: Map<string, Diagnostic[]>;
  pulled: Map<string, Diagnostic[]>;
  /** The version of the text that the pushed diagnostics are about. */
  judged: Map<string, number>;
  /** What the clients were told last, as JSON. */
  told: Map<string, string>;
  waiting: Set<string>;
  timer: NodeJS.Timeout | null;
  /** Ends the diagnostics request that is under way. */
  pulling: AbortController | null;
}

/** Language support for one project. Nothing runs before the first file opens. */
export class LanguageService {
  readonly #options: LanguageServiceOptions;
  readonly #uris: Uris;
  readonly #timeouts: Timeouts;
  readonly #sides: Map<LanguageServerId, Side>;
  #own: readonly LanguageServerConfig[] = [];
  /** Questions that a newer one of the same client replaces. */
  readonly #asking = new Map<Client, Map<string, AbortController>>();
  /** Files that the servers have been told about. */
  readonly #known = new Set<string>();
  #changes: Promise<unknown> = Promise.resolve();
  #missedChecks = 0;
  #noChecksUntil = 0;

  constructor(options: LanguageServiceOptions) {
    this.#options = options;
    this.#uris = new Uris(options.root);
    this.#timeouts = { ...TIMEOUTS, ...options.timeouts };
    this.#sides = new Map(BUILT_IN.map((id) => [id, this.#side(id)]));
    this.configure(options.own ?? []);
  }

  /** Ends the servers that were taken away or changed. Windows open their files again. */
  configure(own: readonly LanguageServerConfig[]): void {
    const same = (one: LanguageServerConfig): boolean => own.some((other) => JSON.stringify(other) === JSON.stringify(one));
    for (const { name } of this.#own.filter((one) => !same(one))) {
      this.#stopSide(this.#sides.get(name)!);
      this.#sides.delete(name);
    }
    this.#own = own;
    for (const one of own) if (!this.#sides.has(one.name)) this.#sides.set(one.name, this.#side(one.name, one));
  }

  status(): LanguageServerStatus[] {
    return [...this.#sides.values()].map((side) => side.server.status);
  }

  // The three below finish at once, so that calls take effect in the order they came in.

  open(client: Client, input: string, text: string): void {
    const file = this.#options.normalise(input);
    const language = languageOf(file, this.#own);
    if (!language) return;
    const side = this.#sides.get(language.server)!;
    let doc = side.documents.get(file);
    if (!doc) {
      doc = { path: file, language: language.id, version: 0, text, clients: new Map(), sent: false, retries: 0 };
      side.documents.set(file, doc);
      this.#remember(file);
    }
    doc.clients.delete(client);
    doc.clients.set(client, text);
    if (!doc.sent || doc.text !== text) this.#update(side, doc, text);
    side.server.start();
    const told = side.told.get(file);
    if (told) client.send("lsp.diagnostics", { path: file, items: JSON.parse(told) as Diagnostic[] });
  }

  change(client: Client, input: string, text: string): void {
    const found = this.#find(input);
    if (!found) return;
    const { side, doc } = found;
    if (!doc.clients.delete(client)) throw notOpen();
    doc.clients.set(client, text);
    if (doc.text !== text) this.#update(side, doc, text);
  }

  close(client: Client, input: string): void {
    const file = this.#options.normalise(input);
    for (const side of this.#sides.values()) {
      const doc = side.documents.get(file);
      if (doc) this.#release(side, doc, client);
    }
  }

  clientLeft(client: Client): void {
    for (const controller of this.#asking.get(client)?.values() ?? []) controller.abort();
    this.#asking.delete(client);
    for (const side of this.#sides.values()) {
      for (const doc of [...side.documents.values()]) this.#release(side, doc, client);
    }
  }

  async completion(client: Client, input: string, position: Position, trigger?: string): Promise<{ items: CompletionItem[]; incomplete: boolean }> {
    const nothing = { items: [], incomplete: false };
    const found = this.#find(input);
    if (!found || (found.side.server.ready && !found.doc.sent)) return nothing;
    const { side: { server }, doc } = found;
    return this.#latest(client, "completion", async (signal) => {
      const { at, line } = locate(doc.text, position);
      if (trigger !== undefined && server.ready && !server.isTrigger(trigger)) return nothing;
      const context = trigger === undefined ? { triggerKind: 1 } : { triggerKind: 2, triggerCharacter: trigger };
      const answer = await server.request("textDocument/completion", { ...this.#at(doc, at), context }, this.#timeouts.completion, signal);
      if (answer === null) return signal.aborted ? { items: [], incomplete: true } : nothing;
      const enough = AbortSignal.any([signal, AbortSignal.timeout(this.#timeouts.resolve)]);
      const resolve = server.resolves
        ? (item: object) => server.request("completionItem/resolve", item, this.#timeouts.completion, enough) : null;
      return completions(answer, typedBefore(line, at.column), at, resolve);
    });
  }

  async hover(client: Client, input: string, position: Position): Promise<{ markdown: string; range?: Range } | null> {
    return this.#latest(client, "hover", (signal) =>
      this.#ask(input, position, "textDocument/hover", {}, this.#timeouts.hover, toHover, null, signal));
  }

  async signature(client: Client, input: string, position: Position): Promise<SignatureHelp | null> {
    return this.#latest(client, "signature", (signal) =>
      this.#ask(input, position, "textDocument/signatureHelp", {}, this.#timeouts.hover, toSignatureHelp, null, signal));
  }

  async definition(input: string, position: Position): Promise<Location[]> {
    return this.#ask(input, position, "textDocument/definition", {}, this.#timeouts.definition,
      (answer) => toLocations(answer, this.#uris), []);
  }

  async references(input: string, position: Position): Promise<Location[]> {
    return this.#ask(input, position, "textDocument/references", { context: { includeDeclaration: true } }, this.#timeouts.references,
      (answer) => toLocations(answer, this.#uris), []);
  }

  /**
   * For the agent: the errors in a text of one file, without a window. The file counts
   * as open until `end`. Null when there is no language support for it, or not now.
   */
  check(input: string): TypeCheck | null {
    const file = this.#options.normalise(input);
    const language = languageOf(file, this.#own);
    if (!language || Date.now() < this.#noChecksUntil) return null;
    const side = this.#sides.get(language.server)!;
    const client: Client = { send: () => {}, congested: () => false, closed: false };
    return {
      errors: async (text, { signal, timeoutMs, written }) => {
        const late = AbortSignal.timeout(timeoutMs);
        const stop = AbortSignal.any([signal, late]);
        // Also tells the server about a new file, which others may import.
        if (written) this.filesChanged([file]);
        await this.#changes;
        if (stop.aborted || text.length > MAX_TEXT) return null;
        this.open(client, file, text);
        const found = await this.#judge(side, file, text, stop);
        if (found) this.#missedChecks = 0;
        else if (late.aborted && !signal.aborted && ++this.#missedChecks >= MAX_MISSED_CHECKS) {
          this.#missedChecks = 0;
          this.#noChecksUntil = Date.now() + CHECK_PAUSE_MS;
        }
        return found?.filter((item) => item.severity === "error") ?? null;
      },
      end: () => this.close(client, file),
    };
  }

  /** What the server says about exactly this text, or null. */
  async #judge(side: Side, file: string, text: string, stop: AbortSignal): Promise<Diagnostic[] | null> {
    while (await side.server.untilReady(stop)) {
      const doc = side.documents.get(file);
      // A window may have the file open with other text, which goes first.
      if (!doc?.sent || doc.text !== text) return null;
      const { version } = doc;
      if (side.server.pulls) {
        const answer = await side.server.request("textDocument/diagnostic",
          { textDocument: { uri: this.#uris.toUri(file) } }, this.#timeouts.diagnostics, stop).catch(() => undefined);
        if (answer === undefined) return null;
        if (isObj(answer) && answer.kind === "full" && doc.version === version) return toDiagnostics(answer.items);
      } else if (side.judged.get(file) === version) {
        return side.pushed.get(file) ?? [];
      }
      await delay(CHECK_RETRY_MS, undefined, { signal: stop }).catch(() => {});
    }
    return null;
  }

  /** The edits by file that give a symbol another name. */
  async rename(input: string, position: Position, newName: string): Promise<Map<string, TextEdit[]>> {
    if (!/^#?[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*$/u.test(newName)) throw new CoreError("bad-request", "This cannot be a name: use letters, digits and \"_\", and no digit first.");
    await this.#changes;
    const edits = await this.#ask(input, position, "textDocument/rename", { newName }, this.#timeouts.references,
      (answer) => toWorkspaceEdit(answer, this.#uris), null);
    if (!edits || edits.size === 0) throw new CoreError("failed", "This cannot be renamed here. Put the cursor on a name that the project itself defines.");
    return edits;
  }

  /** The text of an open file, as the servers know it. */
  textOf(file: string): string | undefined {
    for (const side of this.#sides.values()) {
      const doc = side.documents.get(file);
      if (doc) return doc.text;
    }
    return undefined;
  }

  /** Null when the server of this file does not format, as Pyright, or cannot run. */
  async format(client: Client, input: string, content: string, options: { tabSize: number; insertSpaces: boolean }): Promise<{ content: string; by: string } | null> {
    const file = this.#options.normalise(input);
    const language = languageOf(file, this.#own);
    if (!language || language.server === "python") return null;
    this.change(client, file, content);
    if (language.server !== "typescript") {
      const { server } = this.#sides.get(language.server)!;
      if (!await server.untilReady(AbortSignal.timeout(this.#timeouts.definition)) || !server.formats) return null;
    }
    const found = this.#find(file);
    if (!found || (found.side.server.ready && !found.doc.sent)) return null;
    const answer = await found.side.server.request("textDocument/formatting",
      { textDocument: { uri: this.#uris.toUri(file) }, options: { ...options, trimTrailingWhitespace: true } }, this.#timeouts.definition);
    const edits = answer === null ? [] : toTextEdits(answer);
    const result = edits && applyEdits(content, edits);
    if (result === null) throw new CoreError("failed", `${titleOf(language.server)} support gave no usable answer.`);
    return { content: result, by: titleOf(language.server) };
  }

  /** Paths that changed on disk, from the watcher. "" means that anything may have. */
  filesChanged(paths: string[]): void {
    const running = [...this.#sides.values()].filter((side) => side.server.status.state !== "off");
    if (running.length === 0) return;
    if (paths.length > MAX_CHANGES || paths.some((file) => file === "" || file === "." || LOCK_FILES.test(file))) {
      this.#known.clear();
      for (const { server } of running) server.restart();
      return;
    }
    const relevant = paths.filter((file) => RELEVANT.test(file) || languageOf(file, this.#own));
    if (relevant.length === 0) return;
    this.#changes = this.#changes.then(async () => {
      const changes = await Promise.all(relevant.map(async (file) => ({ uri: this.#uris.toUri(file), type: await this.#changeOf(file) })));
      for (const side of running) {
        side.server.notify("workspace/didChangeWatchedFiles", { changes });
        this.#pullSoon(side);
      }
    }).catch(() => {});
  }

  /** Ends all servers and forgets all documents. Opening a file starts again. */
  stop(): void {
    for (const asking of this.#asking.values()) for (const controller of asking.values()) controller.abort();
    this.#asking.clear();
    this.#known.clear();
    for (const side of this.#sides.values()) this.#stopSide(side);
  }

  #stopSide(side: Side): void {
    if (side.timer) clearTimeout(side.timer);
    side.timer = null;
    side.pulling?.abort();
    side.documents.clear();
    side.waiting.clear();
    side.pushed.clear();
    side.pulled.clear();
    side.judged.clear();
    for (const file of [...side.told.keys()]) this.#tell(side, file);
    side.server.stop();
  }

  // ------------------------------------------------------------- documents

  #side(id: LanguageServerId, own?: LanguageServerConfig): Side {
    const { root, childEnv, emit, find, limits } = this.#options;
    const side: Side = {
      documents: new Map(), pushed: new Map(), pulled: new Map(), judged: new Map(), told: new Map(), waiting: new Set(), timer: null, pulling: null,
      server: new LanguageServer({
        id, root, uris: this.#uris, childEnv, limits: { ...SERVER_LIMITS, ...limits }, ...(find && { find }), ...(own && { own }),
        onStatus: (status) => {
          emit("lsp.status", status);
          if (status.state !== "failed") return;
          // Nobody keeps these up to date any more.
          side.pushed.clear();
          side.pulled.clear();
          for (const file of [...side.told.keys()]) this.#tell(side, file);
        },
        onReady: () => {
          side.pushed.clear();
          side.judged.clear();
          for (const doc of side.documents.values()) {
            doc.sent = false;
            this.#update(side, doc, doc.text);
          }
          for (const file of [...side.told.keys()]) this.#tell(side, file);
        },
        onDiagnostics: (params) => {
          const file = isObj(params) ? this.#uris.toPath(params.uri) : null;
          if (!isObj(params) || file === null) return;
          if (!side.pushed.has(file) && side.pushed.size >= MAX_REPORTED) return;
          side.pushed.set(file, toDiagnostics(params.diagnostics));
          const version = params.version ?? side.documents.get(file)?.version;
          if (typeof version === "number") side.judged.set(file, version);
          this.#tell(side, file);
        },
        onRefresh: () => this.#pullSoon(side),
      }),
    };
    return side;
  }

  #find(input: string): { side: Side; doc: Document } | null {
    const file = this.#options.normalise(input);
    const language = languageOf(file, this.#own);
    if (!language) return null;
    const side = this.#sides.get(language.server)!;
    const doc = side.documents.get(file);
    if (!doc) throw notOpen();
    return { side, doc };
  }

  /** Takes over the text, and passes it to the server when that is ready. */
  #update(side: Side, doc: Document, text: string): void {
    doc.text = text;
    doc.retries = 0;
    if (!side.server.ready) return;
    const uri = this.#uris.toUri(doc.path);
    if (text.length > MAX_TEXT) {
      this.#withdraw(side, doc);
      return;
    }
    const version = ++doc.version;
    if (doc.sent) {
      side.server.notify("textDocument/didChange", { textDocument: { uri, version }, contentChanges: [{ text }] }, text.length);
    } else {
      doc.sent = true;
      side.server.notify("textDocument/didOpen", { textDocument: { uri, languageId: doc.language, version, text } }, text.length);
    }
    this.#pullSoon(side, doc.path);
  }

  #release(side: Side, doc: Document, client: Client): void {
    if (!doc.clients.delete(client)) return;
    const left = [...doc.clients.values()].at(-1);
    if (left === undefined) {
      side.documents.delete(doc.path);
      this.#withdraw(side, doc);
    } else if (left !== doc.text) {
      this.#update(side, doc, left);
    }
  }

  #withdraw(side: Side, doc: Document): void {
    if (doc.sent) side.server.notify("textDocument/didClose", { textDocument: { uri: this.#uris.toUri(doc.path) } });
    doc.sent = false;
    side.waiting.delete(doc.path);
    side.pulled.delete(doc.path);
    side.judged.delete(doc.path);
    this.#tell(side, doc.path);
  }

  #remember(file: string): void {
    if (this.#known.size >= MAX_KNOWN) this.#known.clear();
    this.#known.add(file);
  }

  /** The LSP number for created, changed or deleted. */
  async #changeOf(file: string): Promise<1 | 2 | 3> {
    const there = await lstat(path.join(this.#options.root, file)).then(() => true, () => false);
    if (!there) {
      for (const known of this.#known) if (known === file || known.startsWith(`${file}/`)) this.#known.delete(known);
      return 3;
    }
    // Servers take news of a file that they already know well, but not the reverse.
    const known = this.#known.has(file);
    this.#remember(file);
    return known ? 2 : 1;
  }

  // ------------------------------------------------------------- questions

  #at(doc: Document, at: Position): object {
    return { textDocument: { uri: this.#uris.toUri(doc.path) }, position: { line: at.line - 1, character: at.column - 1 } };
  }

  async #ask<T>(input: string, position: Position, method: string, more: object, timeout: number,
    convert: (answer: unknown) => T, empty: T, signal?: AbortSignal): Promise<T> {
    const found = this.#find(input);
    if (!found || (found.side.server.ready && !found.doc.sent)) return empty;
    const { side, doc } = found;
    const answer = await side.server.request(method, { ...this.#at(doc, locate(doc.text, position).at), ...more }, timeout, signal);
    return answer === null ? empty : convert(answer);
  }

  /** Runs a question and gives up the one of the same kind before it. */
  async #latest<T>(client: Client, kind: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    let asking = this.#asking.get(client);
    if (!asking) this.#asking.set(client, asking = new Map());
    asking.get(kind)?.abort();
    const controller = new AbortController();
    asking.set(kind, controller);
    try {
      return await run(controller.signal);
    } finally {
      if (asking.get(kind) === controller) asking.delete(kind);
      if (asking.size === 0 && this.#asking.get(client) === asking) this.#asking.delete(client);
    }
  }

  // ----------------------------------------------------------- diagnostics

  /** Sends what is known about a file now, when that is news. */
  #tell(side: Side, file: string): void {
    const items = [...side.pushed.get(file) ?? [], ...side.pulled.get(file) ?? []];
    const json = items.length > 0 ? JSON.stringify(items) : undefined;
    if (side.told.get(file) === json) return;
    if (json) side.told.set(file, json);
    else side.told.delete(file);
    this.#options.emit("lsp.diagnostics", { path: file, items });
  }

  /** Asks for the diagnostics of all open files again, as one file can affect the others. */
  #pullSoon(side: Side, first?: string, wait = PULL_DELAY_MS): void {
    if (!side.server.pulls) return;
    side.pulling?.abort();
    const others = [...side.documents.values()].filter((doc) => doc.sent).map((doc) => doc.path);
    side.waiting = new Set([...(first ? [first] : []), ...side.waiting, ...others]);
    if (side.timer) clearTimeout(side.timer);
    side.timer = setTimeout(() => {
      side.timer = null;
      void this.#pull(side);
    }, wait);
    side.timer.unref();
  }

  async #pull(side: Side): Promise<void> {
    const controller = side.pulling = new AbortController();
    const { signal } = controller;
    for (const file of side.waiting) {
      const doc = side.documents.get(file);
      if (!doc?.sent) {
        side.waiting.delete(file);
        continue;
      }
      let answer: unknown;
      try {
        answer = await side.server.request("textDocument/diagnostic",
          { textDocument: { uri: this.#uris.toUri(file) } }, this.#timeouts.diagnostics, signal);
      } catch {
        answer = undefined; // What was known stays. A restart asks for all of them again.
      }
      if (signal.aborted) return;
      if (answer === null && doc.retries++ < MAX_PULL_RETRIES) return this.#pullSoon(side, file, PULL_RETRY_MS);
      side.waiting.delete(file);
      if (side.documents.get(file) !== doc || !isObj(answer) || answer.kind !== "full") continue;
      side.pulled.set(file, toDiagnostics(answer.items));
      this.#tell(side, file);
    }
    if (side.pulling === controller) side.pulling = null;
  }
}

const notOpen = (): CoreError => new CoreError("bad-request", "This file is not open for language support.");

/** Brings a position into the text, and gives the line it is on. */
function locate(text: string, { line, column }: Position): { at: Position; line: string } {
  let start = 0;
  let number = 1;
  const ends = /\r\n|\r|\n/g;
  for (let match = ends.exec(text); match; match = ends.exec(text)) {
    if (number === line) return at(text.slice(start, match.index));
    start = ends.lastIndex;
    number++;
  }
  return at(text.slice(start));

  function at(content: string): { at: Position; line: string } {
    return { at: { line: number, column: number === line ? Math.min(column, content.length + 1) : content.length + 1 }, line: content };
  }
}
