/** The centre: tabs for files, diffs and views, with conflict handling for files. */
import type { editor as Editor } from "monaco-editor";
import type { FileContent } from "../../shared/protocol.ts";
import { findConflicts, isConflict } from "../../shared/git.ts";
import type { ConflictPlace } from "../../shared/git.ts";
import { guards, setGit } from "../app.ts";
import { fill, h, rovingKeys, uid } from "../lib/dom.ts";
import { icon, mark } from "../lib/icons.ts";
import type { IconName } from "../lib/icons.ts";
import { follow, sendNow } from "../lib/language.ts";
import { errorCode, errorText, rpc } from "../lib/rpc.ts";
import { preferences, preferencesChanged } from "../lib/preferences.ts";
import { load, save } from "../lib/storage.ts";
import { label } from "../lib/visible.ts";
import { keysFor, register, runCommand } from "../commands.ts";
import { choose } from "../parts/dialog.ts";
import { toast, toastError } from "../parts/toast.ts";
import { filesChanged, projectSwitched, reconnected, store } from "../state.ts";

type Lib = typeof import("../lib/monaco.ts");
let libLoading: Promise<Lib> | undefined;
const loadLib = (): Promise<Lib> => (libLoading ??= import("../lib/monaco.ts").then((lib) => {
  lib.openPlacesWith(openFile);
  return lib;
}));

interface FileTab {
  kind: "file";
  id: string;
  path: string;
  model: Editor.ITextModel;
  view: Editor.ICodeEditorViewState | null;
  /** Hash of the disk content this text is based on. */
  version: string;
  savedAlternative: number;
  dirty: boolean;
  saving: boolean;
  autosave?: ReturnType<typeof setTimeout>;
  draft?: ReturnType<typeof setTimeout>;
  /** The core has a copy of text that is not saved. */
  hasDraft?: boolean;
  /** What is on disk now, when it no longer fits the edited text. null: deleted. */
  conflict?: { disk: FileContent | null };
}

type DiffSource = () => Promise<{ before: string; after: string }>;
interface DiffTab {
  kind: "diff";
  id: string;
  path: string;
  title: string;
  note: string;
  source: DiffSource;
  models: { original: Editor.ITextModel; modified: Editor.ITextModel };
}

interface ViewTab { kind: "view"; id: string; title: string; icon: IconName; element: HTMLElement; shown?: () => void }

type Tab = FileTab | DiffTab | ViewTab;

let tabs: Tab[] = [];
let active: Tab | null = null;
/** Bumped to drop results of opens that were overtaken by a project switch. */
let era = 0;

/** Owns the tabs only by reference, as the close buttons between them are no tabs. */
const tabList = h("div", { role: "tablist", "aria-label": "Open editors" });
const strip = h("div", { class: "tabs" });
const bar = h("div", { class: "bar-slot" });
const codeHost = h("div", { class: "code-host" });
const diffHost = h("div", { class: "code-host" });
const viewHost = h("div", { class: "view-host" });
const emptyHost = h("div", { class: "view-host" });
const body = h("div", { class: "editor-body", role: "tabpanel", id: "editor-body", "aria-label": "Editor" },
  codeHost, diffHost, viewHost, emptyHost);

let codeEditor: Editor.IStandaloneCodeEditor | undefined;
let diffEditor: Editor.IStandaloneDiffEditor | undefined;

const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const fileTab = (path: string): FileTab | undefined =>
  tabs.find((tab): tab is FileTab => tab.kind === "file" && tab.path === path);
const titleOf = (tab: Tab): string => (tab.kind === "file" ? baseName(tab.path) : tab.title);
const isDirty = (tab: Tab): tab is FileTab => tab.kind === "file" && tab.dirty;

// ----------------------------------------------------------------- opening

export interface Place { line: number; column?: number }

const opening = new Map<string, Promise<FileTab | undefined>>();

export async function openFile(path: string, place?: Place, focus = true): Promise<void> {
  let tab = fileTab(path);
  if (!tab) {
    let pending = opening.get(path);
    if (!pending) {
      pending = readTab(path).finally(() => opening.delete(path));
      opening.set(path, pending);
    }
    tab = await pending;
    if (!tab) return;
  }
  await activate(tab, focus);
  if (place && codeEditor && active === tab) {
    const position = { lineNumber: place.line, column: place.column ?? 1 };
    codeEditor.setPosition(position);
    codeEditor.revealPositionInCenter(position);
  }
}

async function readTab(path: string): Promise<FileTab | undefined> {
  const mine = era;
  try {
    const [{ monaco, modelUri }, file] = await Promise.all([loadLib(), rpc.call("fs.read", { path })]);
    if (mine !== era) return undefined;
    const known = fileTab(file.path);
    if (known) return known;
    const uri = modelUri(file.path);
    monaco.editor.getModel(uri)?.dispose();
    const model = monaco.editor.createModel(file.content, undefined, uri);
    const tab: FileTab = {
      kind: "file", id: `file:${file.path}`, path: file.path, model, view: null, version: file.version,
      savedAlternative: model.getAlternativeVersionId(), dirty: false, saving: false,
    };
    watchModel(tab);
    tabs.push(tab);
    return tab;
  } catch (error) {
    if (mine === era) toast(`Could not open ${path}: ${errorText(error)}`, "error");
    return undefined;
  }
}

function watchModel(tab: FileTab): void {
  tab.model.onDidChangeContent(() => { updateDirty(tab); autosaveSoon(tab); draftSoon(tab); if (active === tab) lookForPlaces(); });
  follow(tab.path, tab.model);
}

function updateDirty(tab: FileTab): void {
  const dirty = tab.model.getAlternativeVersionId() !== tab.savedAlternative;
  if (dirty === tab.dirty) return;
  tab.dirty = dirty;
  if (!dirty) dropDraft(tab);
  renderTabs();
}

export async function openDiff(options: { key: string; path: string; title: string; note: string; source: DiffSource }): Promise<void> {
  const id = `diff:${options.key}`;
  let tab = tabs.find((t): t is DiffTab => t.id === id);
  if (!tab) {
    const mine = era;
    try {
      const [{ monaco, modelUri }, texts] = await Promise.all([loadLib(), options.source()]);
      if (mine !== era || tabs.some((t) => t.id === id)) return;
      const make = (text: string, side: string): Editor.ITextModel => {
        const uri = modelUri(`${options.path}`, `khula-${side}-${++diffCount}`);
        return monaco.editor.createModel(text, undefined, uri);
      };
      tab = {
        kind: "diff", id, path: options.path, title: options.title, note: options.note, source: options.source,
        models: { original: make(texts.before, "before"), modified: make(texts.after, "after") },
      };
      tabs.push(tab);
    } catch (error) {
      return toastError(error);
    }
  } else {
    void refreshDiff(tab);
  }
  await activate(tab);
}
let diffCount = 0;

async function refreshDiff(tab: DiffTab): Promise<void> {
  try {
    const { before, after } = await tab.source();
    if (tab.models.original.isDisposed()) return;
    if (tab.models.original.getValue() !== before) tab.models.original.setValue(before);
    if (tab.models.modified.getValue() !== after) tab.models.modified.setValue(after);
  } catch { /* the last text stays; the source reports its own errors when opened */ }
}

export function openView(view: Omit<ViewTab, "kind">): void {
  let tab = tabs.find((t) => t.id === view.id);
  if (!tab) tabs.push(tab = { kind: "view", ...view });
  void activate(tab);
}

export const isViewShown = (id: string): boolean => active?.id === id;

// --------------------------------------------------------------- switching

async function activate(tab: Tab, focus = true): Promise<void> {
  if (active?.kind === "file" && codeEditor) active.view = codeEditor.saveViewState();
  active = tab;
  codeHost.hidden = tab.kind !== "file";
  diffHost.hidden = tab.kind !== "diff";
  viewHost.hidden = tab.kind !== "view";
  emptyHost.hidden = true;
  renderTabs();
  renderBar();
  rememberTabs();

  if (tab.kind === "view") {
    fill(viewHost, tab.element);
    tab.shown?.();
    if (focus) (tab.element.querySelector<HTMLElement>("[data-autofocus]") ?? tab.element).focus();
  } else {
    const { monaco, editorOptions, diffOptions, personalOptions } = await loadLib();
    if (active !== tab) return;
    if (tab.kind === "file") {
      if (!codeEditor) {
        codeEditor = monaco.editor.create(codeHost, { ...editorOptions, ...personalOptions(), model: null });
        codeEditor.onDidChangeCursorPosition(({ position }) =>
          store.set({ cursor: { line: position.lineNumber, column: position.column } }));
      }
      codeEditor.setModel(tab.model);
      codeEditor.updateOptions({ ariaLabel: `Editor, ${tab.path}` });
      if (!tab.conflict) renderMergeBar(tab);
      if (tab.view) codeEditor.restoreViewState(tab.view);
      const at = codeEditor.getPosition();
      store.set({ cursor: at && { line: at.lineNumber, column: at.column } });
      if (focus) codeEditor.focus();
    } else {
      diffEditor ??= monaco.editor.createDiffEditor(diffHost, { ...diffOptions, ...personalOptions() });
      diffEditor.setModel(tab.models);
      if (focus) diffEditor.getModifiedEditor().focus();
    }
  }
  if (tab.kind !== "file") store.set({ cursor: null });
}

function showEmpty(): void {
  active = null;
  codeEditor?.setModel(null);
  diffEditor?.setModel(null);
  codeHost.hidden = diffHost.hidden = viewHost.hidden = true;
  emptyHost.hidden = false;
  const hint = (id: string, text: string): HTMLElement =>
    h("li", null, h("button", { type: "button", class: "hint", onclick: () => runCommand(id) },
      h("span", null, text), h("kbd", null, keysFor(id))));
  fill(emptyHost, h("div", { class: "editor-empty" }, mark(56),
    h("p", null, "Nothing open yet."),
    h("ul", null,
      hint("quick-open", "Find a file by name"),
      hint("focus-composer", "Ask the agent for something"),
      hint("palette", "See every command"))));
  store.set({ cursor: null });
  renderTabs();
  renderBar();
  rememberTabs();
}

function drop(tab: Tab): void {
  const at = tabs.indexOf(tab);
  if (at < 0) return;
  tabs.splice(at, 1);
  if (active === tab) {
    const next = tabs[Math.min(at, tabs.length - 1)];
    active = null;
    if (next) void activate(next);
    else showEmpty();
  } else {
    renderTabs();
    rememberTabs();
  }
  if (tab.kind === "file") dropDraft(tab);
  dispose(tab);
}

function dispose(tab: Tab): void {
  if (tab.kind === "file") {
    clearTimeout(tab.autosave);
    clearTimeout(tab.draft);
    tab.model.dispose();
  }
  if (tab.kind !== "diff") return;
  // Monaco requires a diff editor to let go of its models before they are disposed.
  if (diffEditor?.getModel()?.original === tab.models.original) diffEditor.setModel(null);
  tab.models.original.dispose();
  tab.models.modified.dispose();
}

export async function closeTab(tab: Tab | null = active): Promise<boolean> {
  if (!tab) return true;
  if (isDirty(tab)) {
    if (active !== tab) await activate(tab);
    const answer = await choose(`Save changes to ${baseName(tab.path)}?`,
      [h("p", null, "Your edits are only in this window. Closing without saving loses them.")],
      [{ value: "discard", label: "Close without saving", style: "danger" }, { value: "keep", label: "Cancel" },
        { value: "save", label: "Save and close", style: "primary" }]);
    if (answer === "save") { if (!(await saveTab(tab))) return false; }
    else if (answer !== "discard") return false;
  }
  drop(tab);
  return true;
}

// ------------------------------------------------------------------ saving

export async function saveActive(): Promise<void> {
  if (active?.kind !== "file") return;
  const tab = active;
  if (preferences().formatOnSave && !tab.saving && !tab.conflict) await format(tab, true);
  await saveTab(tab);
}

const AUTOSAVE_MS = 1_000;
function autosaveSoon(tab: FileTab): void {
  clearTimeout(tab.autosave);
  if (!preferences().autosave || !tab.dirty) return;
  tab.autosave = setTimeout(() => {
    if (!preferences().autosave || !tabs.includes(tab) || !tab.dirty || tab.conflict) return;
    if (tab.saving || !rpc.ready) return autosaveSoon(tab);
    void saveTab(tab);
  }, AUTOSAVE_MS);
}

// ------------------------------------------ copies of what is not saved

/** At most this much typing is lost when the power goes. */
const DRAFT_MS = 800;
const MAX_DRAFT = 9_000_000;

function draftSoon(tab: FileTab): void {
  tab.draft ??= setTimeout(() => keepDraft(tab), DRAFT_MS);
}

function keepDraft(tab: FileTab): void {
  clearTimeout(tab.draft);
  delete tab.draft;
  if (!tab.dirty || !tabs.includes(tab) || tab.model.getValueLength() > MAX_DRAFT) return;
  if (!rpc.ready) return; // Kept as soon as there is a connection again.
  tab.hasDraft = true;
  rpc.call("draft.save", { path: tab.path, content: text(tab.model), version: tab.version }).catch(() => {});
}

function dropDraft(tab: FileTab): void {
  clearTimeout(tab.draft);
  delete tab.draft;
  if (!tab.hasDraft) return;
  tab.hasDraft = false;
  rpc.call("draft.drop", { path: tab.path }).catch(() => {});
}

/** Brings back what was not saved when Khula, the computer or the window ended. */
async function restoreDrafts(): Promise<void> {
  const mine = era;
  const drafts = await rpc.call("draft.list", {}).catch(() => []);
  if (!drafts.length || mine !== era) return;
  const { monaco, modelUri } = await loadLib();
  let first: FileTab | undefined;
  let count = 0;
  for (const draft of drafts) {
    let disk: FileContent | null;
    try {
      disk = await rpc.call("fs.read", { path: draft.path });
    } catch (error) {
      if (errorCode(error) !== "not-found") continue; // The copy stays for the next time.
      disk = null;
    }
    if (mine !== era) return;
    if (disk?.content === draft.content) {
      rpc.call("draft.drop", { path: draft.path }).catch(() => {});
      continue;
    }
    let tab = fileTab(draft.path);
    if (!tab && disk) tab = await readTab(draft.path);
    if (mine !== era) return;
    if (!tab && !disk) {
      const uri = modelUri(draft.path);
      monaco.editor.getModel(uri)?.dispose();
      tab = { kind: "file", id: `file:${draft.path}`, path: draft.path, model: monaco.editor.createModel(draft.content, undefined, uri),
        view: null, version: draft.version, savedAlternative: -1, dirty: false, saving: false };
      watchModel(tab);
      tabs.push(tab);
    }
    if (!tab || tab.dirty) continue; // Typed in already: that is newer.
    replaceText(tab.model, draft.content);
    tab.version = draft.version;
    tab.hasDraft = true;
    if (!disk) markUnsaved(tab);
    else updateDirty(tab);
    if (!disk || disk.version !== draft.version) tab.conflict = { disk };
    count++;
    first ??= tab;
  }
  if (!first) return;
  renderTabs();
  rememberTabs();
  await activate(first, false);
  toast(count === 1 ? `Your unsaved text in ${first.path} is back.` : `Your unsaved text in ${count} files is back.`);
}

/** Saves what is not saved, after a yes. False when something stays unsaved. */
export async function settleUnsaved(why: string): Promise<boolean> {
  const unsaved = tabs.filter(isDirty);
  if (!unsaved.length) return true;
  const answer = await choose("Save your open files?", [h("p", null, why), h("ul", null, unsaved.map((tab) => h("li", null, label(tab.path))))],
    [{ value: "no", label: "Cancel" }, { value: "save", label: unsaved.length === 1 ? "Save the file" : `Save ${unsaved.length} files`, style: "primary" }]);
  if (answer !== "save") return false;
  for (const tab of unsaved) if (!(await saveTab(tab))) return false;
  return true;
}

/** With the project's formatter or the language server, or else with the editor's own. */
async function format(tab: FileTab, quiet: boolean): Promise<void> {
  const { model } = tab;
  const version = model.getVersionId();
  const before = model.getValue();
  const { tabSize, insertSpaces } = model.getOptions();
  try {
    sendNow(tab.path);
    const answer = store.state.project?.trusted
      ? await rpc.call("lsp.format", { path: tab.path, content: before, tabSize, insertSpaces }) : null;
    if (model.isDisposed()) return;
    if (model.getVersionId() !== version) {
      if (!quiet) toast("You typed on while the file was being formatted, so it was left as it is.", "error");
    } else if (answer) {
      if (answer.content !== before) replaceText(model, answer.content);
      if (!quiet) toast(answer.content === before ? "The file is formatted already." : `Formatted by ${answer.by}.`);
    } else if (active === tab) {
      const action = codeEditor?.getAction("editor.action.formatDocument");
      if (action?.isSupported()) await action.run();
      else if (!quiet) toast("There is no formatter for this file. Its language server may be able to: see Languages in Settings. For Python, install Ruff or Black in the project\u2019s .venv.", "error");
    }
  } catch (error) {
    toastError(error); // Saving goes on: the text matters more than its looks.
  }
}

/** The word under the cursor of the open file. */
export function symbolAtCursor(): { path: string; word: string; position: { line: number; column: number } } | null {
  const at = codeEditor?.getPosition();
  if (active?.kind !== "file" || !at) return null;
  const word = active.model.getWordAtPosition(at)?.word;
  return word ? { path: active.path, word, position: { line: at.lineNumber, column: at.column } } : null;
}

/** `true` when the text on screen is now the text on disk. */
async function saveTab(tab: FileTab): Promise<boolean> {
  if (tab.saving) return false;
  if (tab.conflict) {
    toast(`${tab.path} also changed on disk. Choose which version to keep first.`, "error");
    return false;
  }
  tab.saving = true;
  try {
    const alternative = tab.model.getAlternativeVersionId();
    const content = text(tab.model);
    const written = await rpc.call("fs.write", { path: tab.path, content, ...(tab.version ? { baseVersion: tab.version } : {}) });
    tab.version = written.version;
    tab.savedAlternative = alternative;
    updateDirty(tab);
    return !tab.dirty;
  } catch (error) {
    if (errorCode(error) === "conflict") {
      tab.saving = false;
      await compareWithDisk(tab, true);
      return !tab.dirty && !tab.conflict;
    }
    toastError(error);
    return false;
  } finally {
    tab.saving = false;
  }
}

/** Keeps the file's own line ends and byte order mark. */
const text = (model: Editor.ITextModel): string => model.getValue(0, true);

/** Edits only the part that differs: the cursor stays put and the person can undo. */
function replaceText(model: Editor.ITextModel, content: string): void {
  model.pushStackElement();
  // 0 is LF, 1 is CRLF, in Monaco's EndOfLineSequence.
  model.pushEOL(content.includes("\r\n") ? 1 : 0);
  const before = model.getValue();
  const after = content.replace(/^\uFEFF/, "");
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start
    && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  const from = model.getPositionAt(start);
  const to = model.getPositionAt(before.length - end);
  const range = { startLineNumber: from.lineNumber, startColumn: from.column, endLineNumber: to.lineNumber, endColumn: to.column };
  const changed = after.slice(start, after.length - end);
  // A cut inside a surrogate pair or a CRLF would corrupt it: replace everything instead.
  const safe = !/^[\n\udc00-\udfff]|[\r\ud800-\udbff]$/.test(changed) && !/[\r\ud800-\udbff]$/.test(before.slice(0, start));
  model.pushEditOperations([], [safe ? { range, text: changed } : { range: model.getFullModelRange(), text: after }], () => null);
  model.pushStackElement();
}

function setClean(tab: FileTab, file: FileContent): void {
  if (text(tab.model) !== file.content) replaceText(tab.model, file.content);
  tab.version = file.version;
  tab.savedAlternative = tab.model.getAlternativeVersionId();
  delete tab.conflict;
  updateDirty(tab);
  if (active === tab) renderBar();
}

/** Brings a tab in line with the disk, or raises a conflict when it has edits of its own. */
async function compareWithDisk(tab: FileTab, mustDiffer = false): Promise<void> {
  if (tab.saving || isOwnWork(tab.path)) return;
  let disk: FileContent | null;
  try {
    disk = await rpc.call("fs.read", { path: tab.path });
  } catch (error) {
    if (errorCode(error) !== "not-found") return void (rpc.ready && toastError(error));
    disk = null;
  }
  if (!tabs.includes(tab) || tab.saving || isOwnWork(tab.path)) return;
  if (disk && disk.version === tab.version && !mustDiffer) {
    if (tab.conflict) { delete tab.conflict; if (active === tab) renderBar(); }
    return;
  }
  if (disk && (!tab.dirty || disk.content === text(tab.model))) return setClean(tab, disk);
  tab.conflict = { disk };
  if (!disk) markUnsaved(tab);
  renderTabs();
  if (active === tab) renderBar();
}

/** The file is gone, so the text here is the only copy. */
function markUnsaved(tab: FileTab): void {
  tab.savedAlternative = -1;
  updateDirty(tab);
}

function renderBar(): void {
  const tab = active;
  if (tab?.kind === "diff") {
    return fill(bar, h("div", { class: "note-bar" }, icon("diff", 14), h("span", null, label(tab.path), ` \u2013 ${tab.note}`)));
  }
  if (tab?.kind !== "file") return fill(bar);
  if (!tab.conflict) return renderMergeBar(tab);
  const { disk } = tab.conflict;
  const settle = (): void => {
    delete tab.conflict;
    renderTabs();
    renderBar();
    codeEditor?.focus();
  };
  const keep = (): void => {
    tab.version = disk?.version ?? "";
    draftSoon(tab);
    settle();
    if (!disk) void saveTab(tab);
  };
  fill(bar, h("div", { class: "conflict-bar", role: "alert" }, icon("warn"),
    h("span", null, disk
      ? "This file changed on disk while you were editing it."
      : "This file was deleted on disk. The text here is the only copy."),
    h("div", { class: "row" }, disk ? [
      h("button", { type: "button", class: "button button-small", onclick: () => void openDiff({
        key: `conflict:${tab.path}`, path: tab.path, title: `${baseName(tab.path)} (disk / mine)`,
        note: "on disk, against your unsaved text",
        source: async () => ({ before: (await rpc.call("fs.read", { path: tab.path })).content, after: text(tab.model) }),
      }) }, "Compare"),
      h("button", { type: "button", class: "button button-small", onclick: keep }, "Keep mine"),
      h("button", { type: "button", class: "button button-small", onclick: () => setClean(tab, disk) }, "Load theirs"),
    ] : [
      h("button", { type: "button", class: "button button-small", onclick: keep }, "Save it again"),
      h("button", { type: "button", class: "button button-small", onclick: () => drop(tab) }, "Close"),
    ])));
}

// ------------------------------------------------------- merge conflicts

const inMerge = (tab: FileTab): boolean => store.state.git?.files.some((file) => file.path === tab.path && isConflict(file)) ?? false;
const placesOf = (tab: FileTab): ConflictPlace[] => findConflicts(tab.model.getLinesContent());
let marks: Editor.IEditorDecorationsCollection | undefined;
let placesShown = -1;

/** What Git could not merge, in the open file. The text is the truth, so typing counts too. */
function lookForPlaces(): void {
  const tab = active;
  if (tab?.kind !== "file" || tab.conflict) return;
  const places = inMerge(tab) ? placesOf(tab) : null;
  if ((places?.length ?? -1) !== placesShown) renderMergeBar(tab);
  else drawMarks(places ?? []);
}

function drawMarks(places: ConflictPlace[]): void {
  marks?.clear();
  if (!codeEditor || active?.kind !== "file" || codeEditor.getModel() !== active.model) return;
  const lines = (from: number, to: number, className: string): Editor.IModelDeltaDecoration[] => (to < from ? [] : [{
    range: { startLineNumber: from, startColumn: 1, endLineNumber: to, endColumn: 1 }, options: { isWholeLine: true, className },
  }]);
  marks = codeEditor.createDecorationsCollection(places.flatMap((place) => [
    ...lines(place.start, (place.base ?? place.middle) - 1, "merge-current"),
    ...lines(place.middle + 1, place.end, "merge-incoming"),
  ]));
}

/** The place at the cursor, or else the next one, or else the first. */
function placeHere(places: ConflictPlace[]): ConflictPlace | undefined {
  const line = codeEditor?.getPosition()?.lineNumber ?? 1;
  return places.find((place) => line <= place.end) ?? places[0];
}

function goTo(place: ConflictPlace | undefined): void {
  if (!place || !codeEditor) return;
  codeEditor.setPosition({ lineNumber: place.start, column: 1 });
  codeEditor.revealLineInCenter(place.start);
  codeEditor.focus();
}

function settlePlace(tab: FileTab, keep: "current" | "incoming" | "both"): void {
  const place = placeHere(placesOf(tab));
  if (!place) return;
  const { model } = tab;
  const lines = model.getLinesContent();
  const kept = [
    ...(keep === "incoming" ? [] : lines.slice(place.start, (place.base ?? place.middle) - 1)),
    ...(keep === "current" ? [] : lines.slice(place.middle, place.end - 1)),
  ];
  const last = place.end === model.getLineCount();
  model.pushStackElement();
  model.pushEditOperations([], [{
    range: last
      ? { startLineNumber: place.start, startColumn: 1, endLineNumber: place.end, endColumn: model.getLineMaxColumn(place.end) }
      : { startLineNumber: place.start, startColumn: 1, endLineNumber: place.end + 1, endColumn: 1 },
    text: last ? kept.join("\n") : kept.map((line) => `${line}\n`).join(""),
  }], () => null);
  model.pushStackElement();
  codeEditor?.setPosition({ lineNumber: Math.min(place.start, model.getLineCount()), column: 1 });
  const next = placeHere(placesOf(tab));
  if (next) goTo(next); else codeEditor?.focus();
}

async function markSolved(tab: FileTab): Promise<void> {
  if (tab.dirty && !(await saveTab(tab))) return;
  try {
    setGit(await rpc.call("git.stage", { paths: [tab.path] }));
    toast(`${baseName(tab.path)} is marked as solved.`);
  } catch (error) {
    toastError(error);
  }
}

function renderMergeBar(tab: FileTab): void {
  const places = inMerge(tab) ? placesOf(tab) : null;
  placesShown = places?.length ?? -1;
  drawMarks(places ?? []);
  if (!places) return fill(bar);
  const act = (name: string, run: () => void, title?: string): HTMLElement =>
    h("button", { type: "button", class: "button button-small", title, onclick: run }, name);
  if (!places.length) {
    return fill(bar, h("div", { class: "conflict-bar", role: "status" }, icon("check"),
      h("span", null, "Nothing is marked as in conflict in this file any more. Read it once more, then mark it."),
      act("Mark as solved", () => void markSolved(tab), "Saves the file and stages it")));
  }
  const step = (by: 1 | -1): void => {
    const now = placesOf(tab);
    const line = codeEditor?.getPosition()?.lineNumber ?? 1;
    goTo(by > 0 ? now.find((place) => place.start > line) ?? now[0] : now.findLast((place) => place.start < line) ?? now.at(-1));
  };
  const [{ current, incoming }] = places as [ConflictPlace];
  fill(bar, h("div", { class: "conflict-bar", role: "status" }, icon("warn"),
    h("span", null, `${places.length} ${places.length === 1 ? "place" : "places"} in conflict. Current is `, h("strong", { class: "merge-name-current" }, label(current || "current")),
      ", incoming is ", h("strong", { class: "merge-name-incoming" }, label(incoming || "incoming")), "."),
    h("div", { class: "row" },
      places.length > 1 ? [act("Previous", () => step(-1)), act("Next", () => step(1))] : null,
      act("Keep current", () => settlePlace(tab, "current"), "In the place at the cursor"),
      act("Keep incoming", () => settlePlace(tab, "incoming"), "In the place at the cursor"),
      act("Keep both", () => settlePlace(tab, "both"), "In the place at the cursor"))));
}

// -------------------------------------------------------------------- tabs

const tabIds = new WeakMap<Tab, string>();
const tabIdOf = (tab: Tab): string => {
  const id = tabIds.get(tab) ?? uid("tab");
  tabIds.set(tab, id);
  return id;
};

function renderTabs(): void {
  const focused = strip.contains(document.activeElement)
    ? (document.activeElement as HTMLElement).dataset["tab"] : undefined;
  tabList.setAttribute("aria-owns", tabs.map((tab) => tabIdOf(tab)).join(" "));
  fill(strip, tabList, tabs.map((tab) => {
    const selected = tab === active;
    const dirty = isDirty(tab);
    const name = titleOf(tab);
    const twin = tab.kind === "file" && tabs.some((t) => t !== tab && t.kind === "file" && baseName(t.path) === name);
    const state = dirty ? ", unsaved" : "";
    const glyph: IconName = tab.kind === "diff" ? "diff" : tab.kind === "view" ? tab.icon : "file";
    return h("div", {
      class: `tab ${selected ? "active" : ""} ${dirty ? "dirty" : ""}`, role: "presentation",
      onauxclick: (event) => { if (event.button === 1) void closeTab(tab); },
    },
      h("button", {
        type: "button", role: "tab", id: tabIdOf(tab), class: "tab-main", "data-tab": tab.id, "aria-selected": String(selected),
        "aria-controls": "editor-body", tabindex: selected ? "0" : "-1",
        "aria-label": `${name}${state}`, title: tab.kind === "view" ? name : tab.path,
        onclick: () => void activate(tab),
        onkeydown: (event) => { if (event.key === "Delete") { event.preventDefault(); void closeTab(tab); } },
      }, icon(glyph, 14), h("span", null, label(name)),
        twin && tab.kind === "file" ? h("small", null, label(tab.path.slice(0, -name.length - 1) || "/")) : null),
      h("button", { type: "button", class: "tab-close", tabindex: "-1", "aria-label": `Close ${name}${state}`, onclick: () => void closeTab(tab) },
        h("span", { class: "dot", "aria-hidden": "true" }), icon("close", 12)));
  }));
  strip.hidden = tabs.length === 0;
  if (focused) strip.querySelector<HTMLElement>(`[data-tab="${CSS.escape(focused)}"]`)?.focus();
  strip.querySelector(".active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

const tabsKey = (): string => `tabs:${store.state.project?.root ?? ""}`;
let restoring = false;

function rememberTabs(): void {
  if (!store.state.project || restoring) return;
  const files = tabs.flatMap((tab) => (tab.kind === "file" ? [tab.path] : []));
  save(tabsKey(), files.length ? { files, active: active?.kind === "file" ? active.path : null } : null);
}

async function restoreTabs(): Promise<void> {
  const saved = load<{ files: string[]; active: string | null } | null>(tabsKey(), null);
  if (!saved?.files.length || !store.state.project) return;
  const mine = era;
  restoring = true;
  const made = new Map<string, FileTab>();
  try {
    const { monaco: _ } = await loadLib();
    // One at a time, so tabs keep their order. Files that are gone are left out quietly.
    for (const path of saved.files) {
      const there = await rpc.call("fs.read", { path }).then(() => true, () => false);
      if (mine !== era) return;
      const tab = there ? fileTab(path) ?? await readTab(path) : undefined;
      if (tab) made.set(path, tab);
    }
  } finally {
    restoring = false;
  }
  const wanted = made.get(saved.active ?? "") ?? [...made.values()][0];
  if (mine === era && wanted && !active) await activate(wanted, false);
  else renderTabs();
}

// ------------------------------------------------- changes from elsewhere

const inside = (path: string, dir: string): boolean => path === dir || path.startsWith(`${dir}/`);

/** Paths this window is renaming or deleting; their events are not news. */
const ownWork = new Set<string>();
const isOwnWork = (path: string): boolean => [...ownWork].some((dir) => inside(path, dir));

/** Runs a rename or delete, holding back the "changed on disk" handling meanwhile. */
export async function ownChange(path: string, action: () => Promise<void>): Promise<void> {
  ownWork.add(path);
  try { await action(); } finally {
    ownWork.delete(path);
    onFilesChanged([path]);
  }
}

export async function fileRenamed(from: string, to: string): Promise<void> {
  if (!tabs.some((tab) => tab.kind === "file" && inside(tab.path, from))) return;
  const { monaco, modelUri } = await loadLib();
  for (const tab of tabs) {
    if (tab.kind !== "file" || !inside(tab.path, from)) continue;
    const old = tab.model;
    dropDraft(tab);
    tab.path = to + tab.path.slice(from.length);
    tab.id = `file:${tab.path}`;
    const uri = modelUri(tab.path);
    monaco.editor.getModel(uri)?.dispose();
    const { dirty } = tab;
    tab.model = monaco.editor.createModel(text(old), undefined, uri);
    tab.savedAlternative = dirty ? -1 : tab.model.getAlternativeVersionId();
    watchModel(tab);
    if (dirty) draftSoon(tab);
    if (active === tab) codeEditor?.setModel(tab.model);
    old.dispose();
  }
  renderTabs();
  rememberTabs();
}

export function fileDeleted(path: string): void {
  for (const tab of [...tabs]) {
    if (tab.kind !== "file" || !inside(tab.path, path)) continue;
    if (tab.dirty) {
      tab.conflict = { disk: null };
      markUnsaved(tab);
      if (active === tab) renderBar();
    } else {
      drop(tab);
    }
  }
}

function onFilesChanged(paths: string[]): void {
  const everything = paths.some((path) => path === "" || path === ".");
  for (const tab of tabs) {
    if (tab.kind === "view" || !(everything || paths.some((path) => inside(tab.path, path)))) continue;
    if (tab.kind === "file") void compareWithDisk(tab); else void refreshDiff(tab);
  }
}

/** The open file and selected lines, for mentioning them to the agent. */
export function currentReference(): string | null {
  if (active?.kind !== "file") return null;
  const selection = codeEditor?.getSelection();
  if (!selection || selection.isEmpty()) return active.path;
  const { startLineNumber: from, endLineNumber: to } = selection;
  return `${active.path}:${from}${to > from ? `-${to}` : ""}`;
}

export const hasActiveFile = (): boolean => active?.kind === "file";
export const activePath = (): string | null => (active?.kind === "file" ? active.path : null);

export function stepTab(by: 1 | -1): void {
  if (!active || tabs.length < 2) return;
  const next = tabs[(tabs.indexOf(active) + by + tabs.length) % tabs.length];
  if (next) void activate(next);
}

export function focusEditor(): void {
  if (active?.kind === "file") codeEditor?.focus();
  else if (active?.kind === "diff") diffEditor?.focus();
  else (body.querySelector<HTMLElement>(".view-host:not([hidden]) :is(button, input, [tabindex])"))?.focus();
}

/** Runs one of Monaco's actions at the cursor, also when the editor does not have the focus. */
function atCursor(action: string): void {
  codeEditor?.focus();
  codeEditor?.trigger("khula", action, null);
}

export function editorPanel(): HTMLElement {
  const enabled = hasActiveFile;
  register(
    { id: "definition", title: "Go to definition", keys: "F12", enabled, run: () => atCursor("editor.action.revealDefinition") },
    { id: "references", title: "Find all references", keys: "Shift+F12", enabled, run: () => atCursor("editor.action.goToReferences") },
    { id: "next-problem", title: "Go to the next problem", keys: "F8", enabled, run: () => atCursor("editor.action.marker.nextInFiles") },
    { id: "previous-problem", title: "Go to the previous problem", keys: "Shift+F8", enabled, run: () => atCursor("editor.action.marker.prevInFiles") },
  );
  register({ id: "format", title: "Format file", keys: "Shift+Alt+F", enabled, run: () => { if (active?.kind === "file") void format(active, false); } });
  preferencesChanged.on(() => {
    for (const tab of tabs) if (tab.kind === "file") autosaveSoon(tab);
    if (codeEditor || diffEditor) void loadLib().then(({ personalOptions }) => {
      codeEditor?.updateOptions(personalOptions());
      diffEditor?.updateOptions(personalOptions());
    });
  });
  rovingKeys(strip, "[role=tab]", "horizontal");
  filesChanged.on(onFilesChanged);
  store.watch((s) => [s.git], lookForPlaces);
  reconnected.on(() => {
    onFilesChanged([""]);
    for (const tab of tabs) if (tab.kind === "file") keepDraft(tab);
  });
  projectSwitched.on(() => {
    era++;
    tabs.forEach(dispose);
    tabs = [];
    restoring = true;
    showEmpty();
    restoring = false;
    if (store.state.project) void restoreTabs().then(restoreDrafts);
  });
  guards.mayLeaveProject = async () => {
    for (const tab of tabs.filter(isDirty)) if (!(await closeTab(tab))) return false;
    return true;
  };
  window.addEventListener("beforeunload", (event) => {
    for (const tab of tabs) if (tab.kind === "file" && tab.draft) keepDraft(tab);
    if (tabs.some(isDirty)) event.preventDefault();
  });
  showEmpty();
  return h("div", { class: "sheet" }, strip, bar, body);
}
