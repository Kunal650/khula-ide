/** The project tree: loads folders when they are opened, follows changes on disk. */
import type { FileEntry } from "../../shared/protocol.ts";
import { debounce, fill, h } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { errorCode, rpc } from "../lib/rpc.ts";
import { label } from "../lib/visible.ts";
import { confirmDanger } from "../parts/dialog.ts";
import { openMenu } from "../parts/menu.ts";
import { openHistory } from "./history.ts";
import { attempt, toastError } from "../parts/toast.ts";
import { filesChanged, projectSwitched, reconnected, store } from "../state.ts";
import { fileDeleted, fileRenamed, openFile, ownChange } from "./editor.ts";

interface Row { entry: FileEntry; depth: number }
/** The row being typed into: a new entry inside `parent`, or a rename of `entry`. */
type Draft = { kind: "new"; parent: string; type: "file" | "dir" } | { kind: "rename"; entry: FileEntry };

const parentOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const join = (dir: string, name: string): string => (dir ? `${dir}/${name}` : name);

const children = new Map<string, FileEntry[]>();
const expanded = new Set<string>();
let selected = "";
let draft: Draft | null = null;

const tree = h("div", { class: "tree", role: "tree", "aria-label": "Project files" });

function sorted(entries: FileEntry[]): FileEntry[] {
  return [...entries].sort((a, b) =>
    a.type === b.type ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.type === "dir" ? -1 : 1);
}

async function loadDir(path: string): Promise<void> {
  try {
    children.set(path, sorted(await rpc.call("fs.list", { path })));
  } catch (error) {
    children.delete(path);
    expanded.delete(path);
    if (errorCode(error) !== "not-found" && rpc.ready) toastError(error);
  }
}

function rows(path = "", depth = 0): Row[] {
  return (children.get(path) ?? []).flatMap((entry) => [
    { entry, depth },
    ...(entry.type === "dir" && expanded.has(entry.path) ? rows(entry.path, depth + 1) : []),
  ]);
}

const depthOf = (path: string): number => (path ? path.split("/").length : 0);

function render(): void {
  if (tree.querySelector(".tree-input:focus") && draft) return;
  const hadFocus = tree.contains(document.activeElement);
  const list = rows();
  // Nothing is selected until the person picks a row, so that a new file or
  // folder does not land inside whichever folder happens to come first.
  if (!list.some((row) => row.entry.path === selected)) selected = "";
  const out: HTMLElement[] = [];
  if (draft?.kind === "new" && draft.parent === "") out.push(draftRow(draft, 0));
  for (const row of list) {
    if (draft?.kind === "rename" && draft.entry.path === row.entry.path) out.push(draftRow(draft, row.depth));
    else out.push(rowFor(row));
    if (draft?.kind === "new" && draft.parent === row.entry.path) out.push(draftRow(draft, row.depth + 1));
  }
  if (!out.length && children.has("")) {
    out.push(h("p", { class: "empty" }, "This folder is empty. Create a file to start, or ask the agent to set something up."));
  }
  fill(tree, out);
  // The Tab key still needs one row to land on.
  if (!selected) tree.querySelector<HTMLElement>("[role=treeitem]")?.setAttribute("tabindex", "0");
  const input = tree.querySelector<HTMLInputElement>(".tree-input");
  if (input) {
    input.focus();
    const dot = draft?.kind === "rename" && draft.entry.type === "file" ? input.value.lastIndexOf(".") : -1;
    input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
  } else if (hadFocus) {
    focusRow(selected || (list[0]?.entry.path ?? ""));
  }
}

function rowFor({ entry, depth }: Row): HTMLElement {
  const isDir = entry.type === "dir";
  const open = expanded.has(entry.path);
  return h("div", {
    class: "tree-row", role: "treeitem", "data-path": entry.path, "data-type": entry.type,
    "aria-level": depth + 1, "aria-expanded": isDir ? String(open) : null,
    "aria-selected": String(entry.path === selected), tabindex: entry.path === selected ? "0" : "-1",
    style: `--depth:${depth}`,
  }, isDir ? icon("chevron", 12) : icon("file", 14), h("span", { class: "tree-name" }, label(entry.name)));
}

function draftRow(current: Draft, depth: number): HTMLElement {
  const isDir = current.kind === "new" ? current.type === "dir" : current.entry.type === "dir";
  const input = h("input", {
    class: "tree-input", type: "text", spellcheck: "false", autocomplete: "off",
    value: current.kind === "rename" ? current.entry.name : "",
    "aria-label": current.kind === "rename" ? `New name for ${current.entry.name}` : isDir ? "Folder name" : "File name",
  });
  let settled = false;
  const finish = async (commit: boolean): Promise<void> => {
    if (settled) return;
    settled = true;
    const name = input.value.trim();
    draft = null;
    input.blur();
    if (commit && name) await commitDraft(current, name);
    render();
    if (!commit) focusRow(selected);
  };
  input.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter" && !event.isComposing) void finish(true);
    if (event.key === "Escape") void finish(false);
  });
  input.addEventListener("blur", () => void finish(true));
  return h("div", { class: "tree-row", style: `--depth:${depth}` }, icon(isDir ? "chevron" : "file", isDir ? 12 : 14), input);
}

async function commitDraft(current: Draft, name: string): Promise<void> {
  if (current.kind === "new") {
    const made = await attempt(() => rpc.call("fs.create", { path: join(current.parent, name), type: current.type }));
    if (!made) return;
    await loadDir(current.parent);
    selected = made.path;
    if (made.type === "file") void openFile(made.path);
    return;
  }
  const from = current.entry.path;
  const to = join(parentOf(from), name);
  if (to === from) return;
  let moved: FileEntry | undefined;
  await ownChange(from, async () => {
    moved = await attempt(() => rpc.call("fs.rename", { from, to }));
    if (moved) await fileRenamed(from, moved.path);
  });
  if (!moved) return;
  if (expanded.delete(from)) expanded.add(moved.path);
  await Promise.all([loadDir(parentOf(from)), loadDir(parentOf(moved.path))]);
  if (moved.type === "dir" && expanded.has(moved.path)) await loadDir(moved.path);
  selected = moved.path;
}

async function toggle(path: string, open = !expanded.has(path)): Promise<void> {
  if (open) {
    expanded.add(path);
    if (!children.has(path)) await loadDir(path);
  } else {
    expanded.delete(path);
  }
  render();
}

function focusRow(path: string): void {
  selected = path;
  for (const row of tree.querySelectorAll<HTMLElement>("[role=treeitem]")) {
    const mine = row.dataset["path"] === path;
    row.tabIndex = mine ? 0 : -1;
    row.setAttribute("aria-selected", String(mine));
    if (mine) {
      row.focus();
      row.scrollIntoView({ block: "nearest" });
    }
  }
}

const selectedEntry = (): FileEntry | undefined => rows().find((row) => row.entry.path === selected)?.entry;

async function startNew(type: "file" | "dir"): Promise<void> {
  const entry = selectedEntry();
  const parent = !entry ? "" : entry.type === "dir" ? entry.path : parentOf(entry.path);
  if (parent && !expanded.has(parent)) await toggle(parent, true);
  draft = { kind: "new", parent, type };
  render();
}

function startRename(entry: FileEntry): void {
  draft = { kind: "rename", entry };
  render();
}

async function remove(entry: FileEntry): Promise<void> {
  const what = entry.type === "dir" ? "folder and everything in it" : "file";
  const sure = await confirmDanger(`Delete ${entry.name}?`, [
    h("p", null, `This deletes the ${what} from disk: `, h("code", null, label(entry.path)), "."),
    h("p", null, "Khula cannot bring it back."),
  ], "Delete");
  if (!sure) return;
  await attempt(() => ownChange(entry.path, async () => {
    await rpc.call("fs.delete", { path: entry.path });
    fileDeleted(entry.path);
  }));
  await loadDir(parentOf(entry.path));
  render();
  focusRow(selected);
}

function menuFor(entry: FileEntry, at: { x: number; y: number }): void {
  focusRow(entry.path);
  openMenu([
    ...(entry.type === "file" ? [{ label: "Open", run: () => void openFile(entry.path) }] : []),
    { label: "New file", run: () => void startNew("file") },
    { label: "New folder", run: () => void startNew("dir") },
    ...(entry.type === "file" && store.state.git?.isRepo ? [{ label: "Show history", run: () => openHistory(entry.path) }] : []),
    { label: "Copy path", run: () => void attempt(() => navigator.clipboard.writeText(entry.path)) },
    { label: "Rename", shortcut: "F2", run: () => startRename(entry) },
    { label: "Delete", shortcut: "Del", danger: true, run: () => void remove(entry) },
  ], at, `Actions for ${entry.name}`);
}

function onKey(event: KeyboardEvent): void {
  const entry = selectedEntry();
  if (!entry || (event.target as Element).matches("input")) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const list = rows();
  const at = list.findIndex((row) => row.entry.path === selected);
  const go = (index: number): void => { const row = list[index]; if (row) focusRow(row.entry.path); };
  switch (event.key) {
    case "ArrowDown": go(at + 1); break;
    case "ArrowUp": go(at - 1); break;
    case "Home": go(0); break;
    case "End": go(list.length - 1); break;
    case "ArrowRight":
      if (entry.type === "dir") expanded.has(entry.path) ? go(at + 1) : void toggle(entry.path, true);
      break;
    case "ArrowLeft":
      if (entry.type === "dir" && expanded.has(entry.path)) void toggle(entry.path, false);
      else if (parentOf(entry.path)) focusRow(parentOf(entry.path));
      break;
    case "Enter": case " ":
      if (entry.type === "dir") void toggle(entry.path); else void openFile(entry.path);
      break;
    case "F2": startRename(entry); break;
    case "Delete": void remove(entry); break;
    case "ContextMenu": case "F10": {
      if (event.key === "F10" && !event.shiftKey) return;
      const box = document.activeElement?.getBoundingClientRect();
      if (box) menuFor(entry, { x: box.left + 40, y: box.bottom });
      break;
    }
    default: {
      // Type a letter to jump to the next name that starts with it.
      if (event.key.length !== 1) return;
      const key = event.key.toLowerCase();
      const next = [...list.slice(at + 1), ...list.slice(0, at + 1)].find((row) => row.entry.name.toLowerCase().startsWith(key));
      if (next) focusRow(next.entry.path);
    }
  }
  event.preventDefault();
}

async function reloadAll(): Promise<void> {
  if (!store.state.project) return;
  await Promise.all([...new Set(["", ...children.keys()])].map(loadDir));
  render();
}

let stale = new Set<string>();
const reloadStale = debounce(120, () => {
  const paths = [...stale];
  stale = new Set();
  const dirs = new Set(paths.flatMap((path) => [path, parentOf(path)]).filter((dir) => children.has(dir)));
  void Promise.all([...dirs].map(loadDir)).then(render);
});

/** Opens the folders above a file and selects it, without taking focus. */
export async function revealInTree(path: string): Promise<void> {
  for (let depth = 1; depth < depthOf(path); depth++) {
    const dir = path.split("/").slice(0, depth).join("/");
    expanded.add(dir);
    if (!children.has(dir)) await loadDir(dir);
  }
  selected = path;
  render();
  tree.querySelector(`[data-path="${CSS.escape(path)}"]`)?.scrollIntoView({ block: "nearest" });
}

export const newFile = (): void => void startNew("file");

export function filesPanel(): HTMLElement {
  tree.addEventListener("click", (event) => {
    const row = (event.target as Element).closest<HTMLElement>("[role=treeitem]");
    const path = row?.dataset["path"];
    if (!row || path === undefined) {
      if (event.target === tree) { selected = ""; render(); }
      return;
    }
    focusRow(path);
    if (row.dataset["type"] === "dir") void toggle(path); else void openFile(path);
  });
  tree.addEventListener("contextmenu", (event) => {
    const path = (event.target as Element).closest<HTMLElement>("[role=treeitem]")?.dataset["path"];
    const entry = rows().find((row) => row.entry.path === path)?.entry;
    if (!entry) return;
    event.preventDefault();
    menuFor(entry, { x: event.clientX, y: event.clientY });
  });
  tree.addEventListener("keydown", onKey);
  tree.addEventListener("focusin", (event) => {
    const path = (event.target as HTMLElement).dataset["path"];
    if (path !== undefined && path !== selected) focusRow(path);
  });

  filesChanged.on((paths) => {
    if (paths.length > 200 || paths.some((path) => path === "" || path === ".")) return void reloadAll();
    for (const path of paths) stale.add(path);
    reloadStale();
  });
  reconnected.on(() => void reloadAll());
  projectSwitched.on(() => {
    children.clear();
    expanded.clear();
    draft = null;
    selected = "";
    fill(tree);
    void reloadAll();
  });

  const tool = (name: string, glyph: Parameters<typeof icon>[0], run: () => void): HTMLElement =>
    h("button", { type: "button", class: "icon-button", "aria-label": name, title: name, onclick: run }, icon(glyph));
  const title = h("h2", { class: "panel-title" });
  store.watch((s) => [s.project?.name], (name) => fill(title, name ? label(name) : "Files"));
  return h("div", { class: "panel" },
    h("header", { class: "panel-head" }, title,
      h("div", { class: "tools" },
        tool("New file", "fileAdd", () => void startNew("file")),
        tool("New folder", "folderAdd", () => void startNew("dir")),
        tool("Refresh files", "refresh", () => void reloadAll()),
        tool("Close all folders", "collapse", () => { expanded.clear(); render(); }))),
    tree);
}
