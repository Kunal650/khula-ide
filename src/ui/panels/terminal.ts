/** Terminal tabs over terminal.* calls. */
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { fill, h, rovingKeys, uid } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { errorCode, rpc } from "../lib/rpc.ts";
import { load, save } from "../lib/storage.ts";
import { attempt, toast } from "../parts/toast.ts";
import { choose } from "../parts/dialog.ts";
import { color, themeChanged } from "../parts/theme.ts";
import { projectSwitched, reconnected, store } from "../state.ts";
import { openTrustPrompt } from "./trust.ts";

interface Session {
  id: string;
  title: string;
  term: Terminal;
  fit: FitAddon;
  host: HTMLElement;
  ended: boolean;
}

let sessions: Session[] = [];
let active: Session | null = null;
let counter = 0;
let starting = false;
/** Output can arrive just before the answer that names its terminal. */
const early = new Map<string, string[]>();

const tabList = h("div", { role: "tablist", "aria-label": "Terminals" });
const strip = h("div", { class: "tabs terminal-tabs" });
const host = h("div", { class: "terminal-host", role: "tabpanel", id: "terminal-body", "aria-label": "Terminal" });
const addButton = h("button", {
  type: "button", class: "icon-button", "aria-label": "New terminal", title: "New terminal", onclick: () => void create(),
}, icon("plus"));

const xtermTheme = () => ({
  background: color("frame"), foreground: color("ink"), cursor: color("accent"),
  cursorAccent: color("frame"), selectionBackground: `${color("accent")}55`,
});

async function openLink(address: string): Promise<void> {
  // The link's text and its address can differ, so show the address first.
  if (!/^https?:\/\//i.test(address)) return toast("Only web links can be opened from the terminal.");
  const answer = await choose("Open this address in your browser?", [h("p", null, h("code", { class: "path" }, address))],
    [{ value: "no", label: "Cancel" }, { value: "yes", label: "Open", style: "primary" }]);
  if (answer === "yes") window.open(address, "_blank", "noopener,noreferrer");
}

export async function create(): Promise<void> {
  if (starting || !store.state.project?.trusted) return;
  starting = true;
  const term = new Terminal({
    fontFamily: "ui-monospace, 'Cascadia Code', 'SF Mono', Menlo, Consolas, 'DejaVu Sans Mono', monospace",
    fontSize: 13, lineHeight: 1.25, scrollback: 5000, theme: xtermTheme(), minimumContrastRatio: 4.5,
    screenReaderMode: load("terminal-reader", false),
    linkHandler: { activate: (_event, address) => void openLink(address) },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  const box = h("div", { class: "terminal-box" });
  host.append(box);
  term.open(box);
  fit.fit();
  const made = await attempt(() => rpc.call("terminal.create", { cols: term.cols, rows: term.rows }));
  starting = false;
  if (!made) {
    term.dispose();
    box.remove();
    return render();
  }
  const session: Session = { id: made.id, title: `Shell ${++counter}`, term, fit, host: box, ended: false };
  sessions.push(session);
  for (const data of early.get(made.id) ?? []) term.write(data);
  early.clear();
  term.onData((data) => {
    if (!session.ended) rpc.call("terminal.write", { id: session.id, data }).catch(() => undefined);
  });
  term.onResize(({ cols, rows }) => {
    if (!session.ended) rpc.call("terminal.resize", { id: session.id, cols, rows }).catch(() => undefined);
  });
  show(session);
}

function show(session: Session | null, focus = true): void {
  active = session;
  for (const other of sessions) other.host.hidden = other !== session;
  render();
  if (!session) return;
  refit();
  if (focus) session.term.focus();
}

function refit(): void {
  if (active && host.clientHeight > 20 && host.clientWidth > 40) active.fit.fit();
}

function end(session: Session, note: string): void {
  if (session.ended) return;
  session.ended = true;
  session.term.write(`\r\n\x1b[2m${note}\x1b[0m\r\n`);
  render();
}

function close(session: Session): void {
  if (!session.ended) rpc.call("terminal.close", { id: session.id }).catch(() => undefined);
  const at = sessions.indexOf(session);
  sessions = sessions.filter((other) => other !== session);
  session.term.dispose();
  session.host.remove();
  if (active === session) show(sessions[Math.min(at, sessions.length - 1)] ?? null);
  else render();
}

function closeAll(): void {
  for (const session of [...sessions]) close(session);
}

function render(): void {
  const trusted = store.state.project?.trusted ?? false;
  addButton.disabled = !trusted;
  const ids = sessions.map(() => uid("terminal-tab"));
  tabList.setAttribute("aria-owns", ids.join(" "));
  tabList.hidden = !ids.length;
  fill(strip, tabList, sessions.map((session, i) => h("div", { class: `tab ${session === active ? "active" : ""}`, role: "presentation" },
    h("button", {
      type: "button", role: "tab", id: ids[i], class: "tab-main", "aria-selected": String(session === active), "aria-controls": "terminal-body",
      tabindex: session === active ? "0" : "-1", onclick: () => show(session),
    }, session.title, session.ended ? h("small", null, "ended") : null),
    h("button", { type: "button", class: "tab-close", "aria-label": `Close ${session.title}`, onclick: () => close(session) }, icon("close", 12)))));
  host.querySelector(".empty")?.remove();
  if (!trusted) {
    host.append(h("div", { class: "empty" },
      h("p", null, "The terminal is off in restricted mode, because this folder has not been trusted yet."),
      h("button", { type: "button", class: "button", onclick: openTrustPrompt }, "Review trust\u2026")));
  } else if (!sessions.length && !starting) {
    host.append(h("div", { class: "empty" }, h("p", null, "No terminal is open."),
      h("button", { type: "button", class: "button", onclick: () => void create() }, "New terminal")));
  }
}

/** Called when the drawer opens. */
export function terminalShown(): void {
  if (!sessions.length) void create();
  else { refit(); active?.term.focus(); }
}

export const terminalHasFocus = (): boolean => host.contains(document.activeElement);

export function toggleTerminalReader(): void {
  const on = !load("terminal-reader", false);
  save("terminal-reader", on);
  for (const session of sessions) session.term.options.screenReaderMode = on;
  toast(`Terminal screen reader mode is ${on ? "on" : "off"}.`);
}

export function terminalPanel(hide: () => void): HTMLElement {
  rpc.on("terminal.data", ({ id, data }) => {
    const session = sessions.find((s) => s.id === id);
    if (session) session.term.write(data);
    else if (starting) early.set(id, [...(early.get(id) ?? []), data]);
  });
  rpc.on("terminal.exit", ({ id, code }) => {
    const session = sessions.find((s) => s.id === id);
    if (session) end(session, `[The shell ended with code ${code}]`);
  });
  themeChanged.on(() => { for (const session of sessions) session.term.options.theme = xtermTheme(); });
  projectSwitched.on(closeAll);
  store.watch((s) => [s.project?.trusted], (trusted) => {
    if (trusted === false) closeAll();
    render();
  });
  reconnected.on(async () => {
    // The core may have been restarted, and its shells with it.
    for (const session of sessions.filter((s) => !s.ended)) {
      const { cols, rows } = session.term;
      await rpc.call("terminal.resize", { id: session.id, cols, rows }).catch((error) => {
        if (errorCode(error) === "not-found") end(session, "[This shell ended when the core stopped]");
      });
    }
  });
  // The protocol has no way to find these shells again after a reload.
  window.addEventListener("pagehide", closeAll);
  new ResizeObserver(refit).observe(host);
  rovingKeys(strip, "[role=tab]", "horizontal");
  return h("div", { class: "terminal" },
    h("header", { class: "terminal-head" }, strip, addButton,
      h("button", { type: "button", class: "icon-button", "aria-label": "Hide terminal", title: "Hide terminal", onclick: hide }, icon("down"))),
    host);
}
