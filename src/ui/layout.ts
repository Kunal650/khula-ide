/** Arranges the panels, remembers their sizes, and moves focus between them. */
import { fill, h, rovingKeys } from "./lib/dom.ts";
import { icon } from "./lib/icons.ts";
import type { IconName } from "./lib/icons.ts";
import { load, remembered, save } from "./lib/storage.ts";
import { splitter } from "./parts/splitter.ts";
import { agentPanel } from "./panels/agent.ts";
import { editorPanel, focusEditor } from "./panels/editor.ts";
import { filesPanel } from "./panels/files.ts";
import { gitPanel } from "./panels/git.ts";
import { focusSearch, searchPanel } from "./panels/search.ts";
import { openSettings } from "./panels/settings.ts";
import { statusBar } from "./panels/statusbar.ts";
import { terminalHasFocus, terminalPanel, terminalShown } from "./panels/terminal.ts";
import { store } from "./state.ts";
import type { SideView } from "./state.ts";

interface Layout {
  side: number; agent: number; terminal: number;
  sideOpen: boolean; agentOpen: boolean; terminalOpen: boolean;
  view: SideView;
}
const DEFAULTS: Layout = { side: 250, agent: 390, terminal: 240, sideOpen: true, agentOpen: true, terminalOpen: false, view: "files" };
const MIN_CENTRE = 260;
const RAIL = 52;

const layout: Layout = { ...DEFAULTS, ...load<Partial<Layout>>("layout", {}) };
const VIEWS: { id: SideView; name: string; icon: IconName }[] = [
  { id: "files", name: "Files", icon: "files" },
  { id: "search", name: "Search", icon: "search" },
  { id: "git", name: "Git", icon: "branch" },
];

const side = h("aside", { class: "side", id: "side", "aria-label": "Side panel", tabindex: "-1" });
const agent = h("aside", { class: "agent", id: "agent", "aria-label": "Agent", tabindex: "-1" });
const drawer = h("section", { class: "drawer", id: "terminal", "aria-label": "Terminal drawer", tabindex: "-1" });
const centre = h("main", { class: "centre", id: "centre", "aria-label": "Editors", tabindex: "-1" });
const rail = h("nav", { class: "rail", "aria-label": "Views" });
const splits: Record<"side" | "agent" | "terminal", HTMLElement> = {
  side: splitter({
    label: "Side panel width", grows: "right", controls: "side", get: () => layout.side,
    set: (size) => { layout.side = size; apply(); }, collapse: () => toggleSide(false),
    limits: () => [180, Math.max(180, innerWidth - RAIL - MIN_CENTRE - (layout.agentOpen ? layout.agent : 0))],
  }),
  agent: splitter({
    label: "Agent panel width", grows: "left", controls: "agent", get: () => layout.agent,
    set: (size) => { layout.agent = size; apply(); }, collapse: () => toggleAgent(false),
    limits: () => [300, Math.max(300, innerWidth - RAIL - MIN_CENTRE - (layout.sideOpen ? layout.side : 0))],
  }),
  terminal: splitter({
    label: "Terminal height", grows: "up", controls: "terminal", get: () => layout.terminal,
    set: (size) => { layout.terminal = size; apply(); }, collapse: () => toggleTerminal(false),
    limits: () => [110, Math.max(110, innerHeight - 260)],
  }),
};
const panels = new Map<SideView, HTMLElement>();

function apply(): void {
  side.style.width = `${layout.side}px`;
  agent.style.width = `${layout.agent}px`;
  drawer.style.height = `${layout.terminal}px`;
  side.hidden = splits.side.hidden = !layout.sideOpen;
  agent.hidden = splits.agent.hidden = !layout.agentOpen;
  drawer.hidden = splits.terminal.hidden = !layout.terminalOpen;
  for (const [id, panel] of panels) panel.hidden = id !== layout.view;
  drawRail();
  save("layout", layout);
}

function drawRail(): void {
  const focused = rail.contains(document.activeElement) ? document.activeElement?.getAttribute("data-view") : null;
  fill(rail,
    VIEWS.map(({ id, name, icon: glyph }) => {
      const on = layout.sideOpen && layout.view === id;
      return h("button", {
        type: "button", class: "rail-button", "data-view": id, "aria-pressed": String(on), "aria-label": name, title: name,
        onclick: () => (on ? toggleSide(false) : showView(id)),
      }, icon(glyph, 20));
    }),
    h("span", { class: "rail-gap" }),
    h("button", { type: "button", class: "rail-button", "data-view": "agent", "aria-pressed": String(layout.agentOpen), "aria-label": "Agent panel", title: "Agent panel", onclick: () => toggleAgent() }, icon("sprout", 20)),
    h("button", { type: "button", class: "rail-button", "data-view": "settings", "aria-label": "Settings", title: "Settings", onclick: openSettings }, icon("settings", 20)));
  if (focused) rail.querySelector<HTMLElement>(`[data-view="${focused}"]`)?.focus();
}

export function showView(view: SideView): void {
  layout.view = view;
  layout.sideOpen = true;
  store.set({ sideView: view });
  apply();
  if (view === "search") focusSearch();
}

export function toggleSide(open = !layout.sideOpen): void {
  if (!open && side.contains(document.activeElement)) focusEditor();
  layout.sideOpen = open;
  apply();
}

export function toggleAgent(open = !layout.agentOpen): void {
  if (!open && agent.contains(document.activeElement)) focusEditor();
  layout.agentOpen = open;
  apply();
}

/** With the terminal open but not focused, the shortcut goes to it first. */
export function toggleTerminal(open = !layout.terminalOpen || !terminalHasFocus()): void {
  const hadFocus = drawer.contains(document.activeElement);
  layout.terminalOpen = open;
  apply();
  if (open) terminalShown();
  else if (hadFocus) focusEditor();
}

/** F6: walks through the visible regions, so no panel can trap the keyboard. */
export function nextRegion(by: 1 | -1): void {
  const regions = [rail, side, centre, drawer, agent, document.getElementById("status-bar")]
    .filter((region): region is HTMLElement => region !== null && !region.hidden);
  // The terminal lies inside the centre, so the last match is the closest one.
  const at = regions.findLastIndex((region) => region.contains(document.activeElement));
  const region = regions[(at + by + regions.length) % regions.length];
  if (!region) return;
  if (region === centre) return focusEditor();
  if (region === drawer) return terminalShown();
  const inner = region === agent
    ? agent.querySelector<HTMLElement>(".card") ?? agent.querySelector<HTMLElement>("#composer")
    : [...region.querySelectorAll<HTMLElement>("button:not([disabled]), input, textarea, [tabindex='0']")].find((el) => el.offsetParent !== null && el.tabIndex >= 0);
  (inner ?? region).focus();
}

/** Keeps saved sizes from pushing the editor out of a small window. */
function fit(): void {
  if (!layout.agentOpen && !layout.sideOpen) return;
  const room = innerWidth - RAIL - MIN_CENTRE;
  const used = (layout.sideOpen ? layout.side : 0) + (layout.agentOpen ? layout.agent : 0);
  if (used <= room) return;
  if (layout.sideOpen) layout.side = Math.max(180, layout.side - (used - room));
  const left = room - (layout.sideOpen ? layout.side : 0);
  if (layout.agentOpen) layout.agent = Math.max(300, Math.min(layout.agent, left));
  apply();
}

export function workbench(): HTMLElement {
  panels.set("files", filesPanel()).set("search", searchPanel()).set("git", gitPanel());
  side.append(...panels.values());
  agent.append(agentPanel());
  drawer.append(terminalPanel(() => toggleTerminal(false)));
  centre.append(editorPanel(), splits.terminal, drawer);
  rovingKeys(rail, ".rail-button", "vertical");
  apply();
  fit();
  addEventListener("resize", fit);
  remembered.on(() => {
    Object.assign(layout, load<Partial<Layout>>("layout", {}));
    store.set({ sideView: layout.view });
    apply();
    fit();
  });
  const bench = h("div", { class: "workbench" }, rail, side, splits.side, centre, splits.agent, agent);
  const element = h("div", { class: "work", hidden: true }, bench, statusBar());
  store.watch((s) => [Boolean(s.project)], (open) => { element.hidden = !open; });
  // The drawer was open last time: start its shell once a trusted project is there.
  store.watch((s) => [s.project?.root, s.project?.trusted], (root, trusted) => {
    if (root && trusted && layout.terminalOpen) terminalShown();
  });
  return element;
}
