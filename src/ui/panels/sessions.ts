/** The list of earlier sessions, shown in place of the conversation. */
import type { SessionSummary } from "../../shared/protocol.ts";
import { debounce, fill, h, rovingKeys } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { errorText, rpc } from "../lib/rpc.ts";
import { label } from "../lib/visible.ts";
import { confirmDanger } from "../parts/dialog.ts";
import { deleteSession, openSession } from "../session.ts";
import { store } from "../state.ts";

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

function ago(iso: string): string {
  const minutes = (Date.parse(iso) - Date.now()) / 60_000;
  if (Number.isNaN(minutes)) return "";
  if (minutes > -1) return "just now";
  if (minutes > -60) return relative.format(Math.round(minutes), "minute");
  if (minutes > -60 * 24) return relative.format(Math.round(minutes / 60), "hour");
  if (minutes > -60 * 24 * 30) return relative.format(Math.round(minutes / 1440), "day");
  return new Date(iso).toLocaleDateString();
}

export interface SessionsView {
  element: HTMLElement;
  show: () => void;
}

export function sessionsView(onDone: () => void): SessionsView {
  const input = h("input", { type: "search", id: "session-search", placeholder: "Search sessions", "aria-label": "Search sessions" });
  const list = h("ul", { class: "session-list" });
  let turn = 0;

  const load = async (): Promise<void> => {
    const mine = ++turn;
    const query = input.value.trim();
    try {
      const found = await rpc.call("session.list", query ? { query } : {});
      if (mine === turn) render(found, query);
    } catch (error) {
      if (mine === turn) fill(list, h("li", { class: "empty" }, errorText(error)));
    }
  };

  const render = (sessions: SessionSummary[], query: string): void => {
    if (!sessions.length) {
      return fill(list, h("li", { class: "empty" }, query ? "No session matches that." : "No sessions yet. Send the agent a message to start one."));
    }
    const { session, waitingElsewhere } = store.state;
    fill(list, sessions.map((item) => h("li", { class: "session-row" },
      h("button", {
        type: "button", class: "session-open", "aria-current": item.id === session?.id ? "true" : null,
        onclick: async () => { if (await openSession(item.id)) onDone(); },
      }, h("span", null, label(item.title || "Untitled session")),
        h("small", null, ago(item.updatedAt), item.agent ? [" \u00b7 ", label(item.agent)] : null, waitingElsewhere[item.id] ? h("strong", null, " \u00b7 needs approval") : null)),
      h("button", {
        type: "button", class: "icon-button", "aria-label": `Delete session ${item.title || "Untitled session"}`, title: "Delete",
        onclick: async () => {
          const sure = await confirmDanger("Delete this session?", [
            h("p", null, "The conversation and its activity log are removed from this computer. Files the agent changed stay as they are."),
          ], "Delete session");
          if (sure && await deleteSession(item.id)) void load();
        },
      }, icon("close", 14)))));
  };

  input.addEventListener("input", debounce(150, () => void load()));
  rovingKeys(list, ".session-open", "vertical");
  return {
    element: h("div", { class: "sessions", hidden: true }, input, list),
    show: () => { input.value = ""; void load(); input.focus(); },
  };
}
