/** The search-and-choose box behind quick open and the command palette. */
import { fill, h, uid } from "../lib/dom.ts";
import type { Child } from "../lib/dom.ts";
import { errorText } from "../lib/rpc.ts";

export interface PickerItem {
  content: Child[];
  run: () => void;
}

export interface PickerOptions {
  label: string;
  placeholder: string;
  initial?: string;
  empty: string;
  /** May be called again before an earlier call ends; only the newest answer is shown. */
  find: (query: string) => PickerItem[] | Promise<PickerItem[]>;
}

let current: HTMLDialogElement | null = null;

export function openPicker(options: PickerOptions): void {
  current?.close();
  const listId = uid("picker-list");
  let items: PickerItem[] = [];
  let active = 0;
  let turn = 0;
  /** The list still belongs to what was typed before. */
  let stale = false;
  /** Enter was pressed meanwhile: it means the first match of the new list. */
  let chosen = false;

  const input = h("input", {
    type: "text", role: "combobox", "aria-expanded": "true", "aria-controls": listId,
    "aria-autocomplete": "list", "aria-label": options.label, placeholder: options.placeholder,
    autocomplete: "off", spellcheck: "false", value: options.initial ?? "",
  });
  const list = h("div", { id: listId, class: "picker-list", role: "listbox", "aria-label": options.label });
  const note = h("p", { class: "picker-note", role: "status" });
  const dialog = h("dialog", { class: "picker", "aria-label": options.label }, input, list, note);
  current = dialog;

  const setActive = (index: number): void => {
    list.children[active]?.setAttribute("aria-selected", "false");
    active = index;
    const row = list.children[active];
    if (row) {
      row.setAttribute("aria-selected", "true");
      row.scrollIntoView({ block: "nearest" });
      input.setAttribute("aria-activedescendant", row.id);
    } else {
      input.removeAttribute("aria-activedescendant");
    }
  };
  const run = (index: number): void => {
    const item = items[index];
    if (!item) return;
    dialog.close();
    item.run();
  };
  const update = async (): Promise<void> => {
    const mine = ++turn;
    stale = true;
    chosen = false;
    let found: PickerItem[] = [];
    let message = options.empty;
    try { found = await options.find(input.value); } catch (error) { message = errorText(error); }
    if (mine !== turn) return;
    stale = false;
    items = found;
    fill(list, items.map((item, index) => h("div", {
      id: `${listId}-${index}`, role: "option", class: "picker-item", "aria-selected": "false",
      onclick: () => run(index),
    }, item.content)));
    note.textContent = items.length ? "" : message;
    setActive(0);
    if (chosen && current === dialog) run(0);
    chosen = false;
  };

  input.addEventListener("input", () => void update());
  input.addEventListener("keydown", (event) => {
    const last = items.length - 1;
    if (event.isComposing) return;
    if (event.key === "ArrowDown") setActive(active >= last ? 0 : active + 1);
    else if (event.key === "ArrowUp") setActive(active <= 0 ? Math.max(0, last) : active - 1);
    else if (event.key === "Enter") {
      if (stale) chosen = true;
      else run(active);
    }
    else return;
    event.preventDefault();
  });
  dialog.addEventListener("click", (event) => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (current === dialog) current = null;
  });
  document.body.append(dialog);
  dialog.showModal();
  input.select();
  void update();
}
