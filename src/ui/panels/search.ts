/** Text search across the project, grouped by file. */
import type { SearchMatch } from "../../shared/protocol.ts";
import { debounce, fill, h, rovingKeys } from "../lib/dom.ts";
import { errorText, rpc } from "../lib/rpc.ts";
import { label } from "../lib/visible.ts";
import { projectSwitched } from "../state.ts";
import { attempt } from "../parts/toast.ts";
import { replaceInFiles } from "./changes.ts";
import { openFile } from "./editor.ts";

const input = h("input", {
  type: "search", id: "search-input", placeholder: "Text to find", autocomplete: "off", spellcheck: "false",
  "aria-label": "Search in files",
});
const toggle = (text: string, name: string): HTMLButtonElement => {
  const button = h("button", {
    type: "button", class: "chip", "aria-pressed": "false", title: name, "aria-label": name,
    onclick: () => {
      button.setAttribute("aria-pressed", String(button.getAttribute("aria-pressed") !== "true"));
      void search();
    },
  }, text);
  return button;
};
const isOn = (button: HTMLButtonElement): boolean => button.getAttribute("aria-pressed") === "true";
const caseButton = toggle("Aa", "Match case");
const regexButton = toggle(".*", "Regular expression");
const replacement = h("input", { type: "text", placeholder: "Replace with", autocomplete: "off", spellcheck: "false", "aria-label": "Replace with" });
const replaceButton = h("button", { type: "submit", class: "button button-small", disabled: true }, "Replace\u2026");
const summary = h("p", { class: "panel-note", role: "status" });
const results = h("div", { class: "results" });

let turn = 0;

function idle(): void {
  summary.textContent = "Search every file in the project. Ignored files are left out.";
  fill(results);
}

async function search(): Promise<void> {
  const mine = ++turn;
  const query = input.value;
  replaceButton.disabled = !query;
  if (!query) return idle();
  summary.textContent = "Searching\u2026";
  try {
    const found = await rpc.call("search.text", { query, regex: isOn(regexButton), caseSensitive: isOn(caseButton) });
    if (mine === turn) show(found.matches, found.truncated, query);
  } catch (error) {
    if (mine !== turn) return;
    fill(results);
    summary.textContent = errorText(error);
  }
}

async function replace(): Promise<void> {
  if (!input.value) return;
  replaceButton.disabled = true;
  await attempt(() => replaceInFiles({
    query: input.value, regex: isOn(regexButton), caseSensitive: isOn(caseButton), replacement: replacement.value,
  }, () => void search()));
  replaceButton.disabled = !input.value;
}

function show(matches: SearchMatch[], truncated: boolean, query: string): void {
  const groups = Map.groupBy(matches, (match) => match.path);
  const count = `${matches.length} ${matches.length === 1 ? "match" : "matches"} in ${groups.size} ${groups.size === 1 ? "file" : "files"}`;
  summary.textContent = !matches.length ? "No matches. Check the spelling, or turn off match case."
    : truncated ? `First ${count}. Narrow the search to see the rest.` : `${count}.`;
  fill(results, [...groups].map(([path, list]) => {
    const cut = path.lastIndexOf("/") + 1;
    return h("details", { open: true, class: "result-group" },
      h("summary", { title: path }, h("span", { class: "result-file" }, label(path.slice(cut))),
        h("small", null, label(path.slice(0, cut))), h("span", { class: "count" }, list.length)),
      list.map((match) => h("button", {
        type: "button", class: "result", "aria-label": `${path}, line ${match.line}: ${match.text.trim()}`,
        onclick: () => void openFile(match.path, match),
      }, h("span", { class: "line-number" }, match.line), h("code", null, excerpt(match, query)))));
  }));
}

/** The matching line with the match marked, cut around it when the line is long. */
function excerpt({ text, column }: SearchMatch, query: string): (Node | string)[] {
  let at = column - 1;
  let length = 0;
  if (!isOn(regexButton)) {
    const same = (from: number): boolean => text.slice(from, from + query.length).toLowerCase() === query.toLowerCase();
    if (!same(at)) at = text.toLowerCase().indexOf(query.toLowerCase());
    length = at < 0 ? 0 : query.length;
  }
  at = Math.max(0, Math.min(at, text.length));
  const from = at > 60 ? at - 30 : text.length - text.trimStart().length;
  const start = Math.min(from, at);
  return [
    start > 0 && from === at - 30 ? "\u2026" : "", label(text.slice(start, at)),
    ...(length ? [h("mark", null, label(text.slice(at, at + length)))] : []),
    label(text.slice(at + length, at + length + 200)),
  ];
}

export function focusSearch(): void {
  input.focus();
  input.select();
}

export function searchPanel(): HTMLElement {
  const soon = debounce(250, () => void search());
  input.addEventListener("input", soon);
  projectSwitched.on(() => { turn++; input.value = replacement.value = ""; replaceButton.disabled = true; idle(); });
  rovingKeys(results, ".result, summary", "vertical");
  idle();
  return h("div", { class: "panel" },
    h("header", { class: "panel-head" }, h("h2", { class: "panel-title" }, "Search")),
    h("form", { class: "search-form", role: "search", onsubmit: (event) => { event.preventDefault(); soon.cancel(); void search(); } },
      input, caseButton, regexButton),
    h("form", { class: "search-form", onsubmit: (event) => { event.preventDefault(); void replace(); } }, replacement, replaceButton),
    summary, results);
}
