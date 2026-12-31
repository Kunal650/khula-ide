/** The transparency log: everything the open session sent out, ran or changed. */
import type { ActivityEntry } from "../../shared/protocol.ts";
import { debounce, fill, h } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { errorText, rpc } from "../lib/rpc.ts";
import { label } from "../lib/visible.ts";
import { store } from "../state.ts";
import { isViewShown, openView } from "./editor.ts";

const KINDS: Record<ActivityEntry["kind"], string> = {
  "model-request": "Sent to model", "model-response": "Model replied", tool: "Tool",
  permission: "Permission", undo: "Undo", error: "Error",
};

const VIEW_ID = "view:activity";
let entries: ActivityEntry[] = [];
let loadedFor: string | null = null;
const off = new Set<string>();
const open = new Set<string>();

const filter = h("input", { type: "search", id: "activity-filter", placeholder: "Filter by text", "aria-label": "Filter activity by text", "data-autofocus": true });
const chips = h("div", { class: "chips", role: "group", "aria-label": "Kinds of activity" });
const list = h("ol", { class: "log" });
const note = h("p", { class: "panel-note", role: "status" });
const view = h("section", { class: "activity", "aria-label": "Activity log", tabindex: "-1" },
  h("header", null,
    h("div", null, h("h2", null, "Activity"),
      h("p", null, "The full record of this session: what was sent to the model, what ran and what changed.")),
    h("button", { type: "button", class: "button", onclick: exportJson }, icon("download", 14), "Export JSON")),
  h("div", { class: "log-filters" }, filter, chips), note, list);

const keyOf = (entry: ActivityEntry, index: number): string => `${index}:${entry.at}`;

async function refresh(): Promise<void> {
  const id = store.state.session?.id ?? null;
  if (id !== loadedFor) { entries = []; open.clear(); loadedFor = id; }
  if (id) {
    try {
      const got = await rpc.call("session.activity", { id });
      if (loadedFor !== id) return;
      entries = got;
    } catch (error) {
      note.textContent = errorText(error);
      return;
    }
  }
  render();
}

function render(): void {
  const query = filter.value.trim().toLowerCase();
  const shown = entries.map((entry, index) => ({ entry, key: keyOf(entry, index) })).filter(({ entry }) =>
    !off.has(entry.kind) && (!query || `${entry.summary} ${JSON.stringify(entry.detail) ?? ""}`.toLowerCase().includes(query)));
  note.textContent = !store.state.session ? "No session is open. Send the agent a message, or open an earlier session."
    : !entries.length ? "Nothing recorded yet."
    : `Showing ${shown.length} of ${entries.length} entries.`;
  fill(chips, (Object.keys(KINDS) as ActivityEntry["kind"][]).filter((kind) => entries.some((e) => e.kind === kind)).map((kind) =>
    h("button", {
      type: "button", class: "chip", "aria-pressed": String(!off.has(kind)),
      onclick: () => { if (!off.delete(kind)) off.add(kind); render(); },
    }, KINDS[kind])));
  fill(list, shown.map(({ entry, key }) => {
    const detail = h("div", { class: "log-detail" });
    const draw = (): void => {
      if (detail.firstChild) return;
      const text = typeof entry.detail === "string" ? entry.detail : JSON.stringify(entry.detail, null, 2);
      detail.append(h("pre", { tabindex: "0" }, text === undefined ? "No further detail." : label(text)));
    };
    const row = h("details", { class: `log-entry log-${entry.kind}`, open: open.has(key) },
      h("summary", null, h("time", { datetime: entry.at }, new Date(entry.at).toLocaleTimeString()),
        h("span", { class: "log-kind" }, KINDS[entry.kind] ?? entry.kind), h("span", { class: "log-summary" }, label(entry.summary))),
      detail);
    row.addEventListener("toggle", () => { if (row.open) { open.add(key); draw(); } else open.delete(key); });
    if (row.open) draw();
    return h("li", null, row);
  }));
}

function exportJson(): void {
  const session = store.state.session;
  const data = { session: session && { id: session.id, title: session.title }, exportedAt: new Date().toISOString(), entries };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  h("a", { href: url, download: `khula-activity-${session?.id ?? "none"}.json` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function openActivity(): void {
  openView({ id: VIEW_ID, title: "Activity", icon: "log", element: view, shown: () => void refresh() });
}

export function followActivity(): void {
  filter.addEventListener("input", debounce(120, render));
  const soon = debounce(400, () => { if (isViewShown(VIEW_ID)) void refresh(); });
  store.watch((s) => [s.session], soon);
}
