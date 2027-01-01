/** The line at the bottom: where you are, which model, what it costs. */
import { refreshGit } from "../app.ts";
import { register, runCommand } from "../commands.ts";
import { debounce, fill, h } from "../lib/dom.ts";
import type { Child } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { languages, problems, serverName } from "../lib/language.ts";
import { rpc } from "../lib/rpc.ts";
import { label } from "../lib/visible.ts";
import { announce, announceUrgent } from "../parts/announce.ts";
import { currentAgent, currentMode, store } from "../state.ts";
import { openPicker } from "../parts/picker.ts";
import type { PickerItem } from "../parts/picker.ts";
import { focusModes, MODES } from "./composer.ts";
import { activePath, openFile } from "./editor.ts";
import { openSettings } from "./settings.ts";
import { openTrustPrompt } from "./trust.ts";

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const full = new Intl.NumberFormat("en");

const item = (name: string, run: () => void, ...content: Child[]): HTMLElement =>
  h("button", { type: "button", class: "status-item", title: name, onclick: run }, content);

const plural = (count: number, one: string): string => `${count} ${one}${count === 1 ? "" : "s"}`;
const count = (severity: string, path?: string): number =>
  problems(null).filter((item) => item.severity === severity && (path === undefined || item.path === path)).length;

const MAX_LISTED = 200;
const KIND_NAMES = { error: "Error", warning: "Warning", info: "Note", hint: "Hint" };

function findProblems(query: string): PickerItem[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const troubles = words.length ? [] : Object.values(languages.state.servers).flatMap((status): PickerItem[] =>
    (status.message ? [{ content: [h("span", null, `${serverName(status.server)} support`), h("small", null, label(status.message))], run: () => {} }] : []));
  return [...troubles, ...problems(activePath())
    .map((item) => ({ item, text: `${KIND_NAMES[item.severity]}: ${item.message.split("\n")[0]}` }))
    .filter(({ item, text }) => words.every((word) => `${text} ${item.path}`.toLowerCase().includes(word)))
    .slice(0, MAX_LISTED)
    .map(({ item, text }) => ({
      content: [h("span", null, label(text)), h("small", null, label(`${item.path}:${item.range.start.line}`))],
      run: () => void openFile(item.path, item.range.start),
    }))];
}

const listProblems = (): void => openPicker({
  label: "Problems in open files", placeholder: "Filter by text or file", empty: "No problems found.", find: findProblems,
});

/** Shown once a language server has something to do. */
function problemsItem(): HTMLElement {
  const slot = h("div", { class: "status-side" });
  languages.watch((s) => [s.servers, s.diagnostics], (servers, _diagnostics) => {
    const busy = Object.values(servers).filter((status) => status.state !== "off");
    if (!busy.length) return fill(slot);
    const [errors, warnings] = [count("error"), count("warning")];
    const found = [errors ? plural(errors, "error") : "", warnings ? plural(warnings, "warning") : ""].filter(Boolean).join(", ") || "No problems";
    const state = busy.flatMap(({ server, state }) =>
      (state === "starting" ? [`${serverName(server)} starting\u2026`] : state === "failed" ? [`${serverName(server)} support stopped`] : [])).join(", ");
    const ready = busy.filter((status) => status.state === "ready").map((status) => serverName(status.server)).join(" and ");
    const box = item(`List the problems in open files${ready ? `. ${ready} support is on` : ""}`, listProblems,
      icon(errors || warnings ? "warn" : "check", 14), found, state ? h("span", { class: "cost" }, state) : null);
    // Filling the slot must not take the focus away from someone who is on it.
    const focused = slot.contains(document.activeElement);
    fill(slot, box);
    if (focused) box.focus();
  });

  // Not at every change while someone types: when it has settled, and is different.
  let told = "";
  languages.watch((s) => [s.diagnostics], debounce(1_500, () => {
    const path = activePath();
    if (!path) return;
    const errors = count("error", path);
    const before = told;
    told = `${path}:${errors}`;
    if (told === before || (!errors && !before.startsWith(`${path}:`))) return;
    announce(errors ? `${plural(errors, "error")} in ${path}. F8 goes to the next one.` : `No more errors in ${path}.`);
  }));
  return slot;
}

export function statusBar(): HTMLElement {
  register({ id: "problems", title: "List problems in open files", keys: "Mod+Shift+M", enabled: () => store.state.project?.trusted ?? false, run: listProblems });
  const problemsSlot = problemsItem();
  const left = h("div", { class: "status-side" });
  const right = h("div", { class: "status-side" });
  store.watch((s) => [s.project, s.git], (project, git) => {
    if (!project) return fill(left);
    fill(left,
      item(`${project.root}. Open another folder`, () => runCommand("open-folder"), icon("files", 14), label(project.name)),
      project.trusted && project.tooWide ? h("button", { type: "button", class: "status-item status-restricted", title: "Trust covers everything in this folder. See why that is a risk", onclick: openTrustPrompt }, icon("warn", 13), project.tooWide === "drive" ? "Whole drive trusted" : "Home folder trusted") : null,
      project.trusted ? null : h("button", { type: "button", class: "status-item status-restricted", title: "Commands, terminal, Git, auto-edit, language support and MCP tools are off", onclick: openTrustPrompt }, icon("lock", 13), "Restricted mode"),
      git?.isRepo ? item(`${git.files.length} changed files`, () => { void refreshGit(); runCommand("show-git"); },
        icon("branch", 14), label(git.branch ?? "no branch"), git.files.length ? h("span", { class: "count" }, git.files.length) : null) : null,
      item("Show or hide the terminal", () => runCommand("toggle-terminal"), icon("terminal", 14), "Terminal"),
      problemsSlot);
  });
  store.watch((s) => [s.cursor, s.settings, s.session, s.draftMode, s.draftAgent], (cursor, settings, session, _draftMode, _draftAgent) => {
    const usage = session?.usage;
    const total = usage ? usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens : 0;
    const cost = usage?.estimatedCostUsd;
    const detail = usage ? `Input ${full.format(usage.inputTokens)}, output ${full.format(usage.outputTokens)}, cache read ${full.format(usage.cacheReadTokens)}, cache write ${full.format(usage.cacheWriteTokens)} tokens. ${cost === null ? "The price of this model is not known." : "The cost is an estimate."} Open the activity log` : "";
    fill(right,
      cursor ? h("span", { class: "status-item status-plain" }, `Line ${cursor.line}, column ${cursor.column}`) : null,
      session?.agent && typeof cost === "number" && cost > 0 ? item(`What ${session.agent} says this session has cost. Open the activity log`, () => runCommand("activity"), h("span", { class: "cost" }, `about $${cost.toFixed(cost < 1 ? 3 : 2)}`)) : null,
      usage && total ? item(detail, () => runCommand("activity"), `${compact.format(total)} tokens`,
        h("span", { class: "cost" }, typeof cost === "number" ? `about $${cost.toFixed(cost < 1 ? 3 : 2)}` : "cost unknown")) : null,
      item("Choose how much the agent may do", focusModes, MODES.find((mode) => mode.id === currentMode())?.name ?? ""),
      currentAgent() !== null ? item("Settings of other agents", openSettings, label(currentAgent() ?? "")) : settings ? item("Model settings", openSettings, settings.model.model ? label(settings.model.model) : "No model") : null);
  });
  return h("footer", { class: "status-bar", id: "status-bar", "aria-label": "Status", tabindex: "-1" }, left, right);
}

/** A bar across the top while the core cannot be reached. */
export function connectionBar(): HTMLElement {
  const text = h("p");
  const retry = h("button", { type: "button", class: "button button-small", onclick: () => rpc.retryNow() }, "Try now");
  const bar = h("div", { class: "connection-bar", hidden: true }, icon("warn"), text, retry);
  let clock: ReturnType<typeof setInterval> | undefined;
  let told = false;
  store.watch((s) => [s.connection], (connection) => {
    clearInterval(clock);
    bar.dataset["status"] = connection.status;
    if (connection.status === "ready") {
      if (told) announce("Connected again.");
      told = false;
      bar.hidden = true;
      return;
    }
    // The very first attempt is normally instant: no need to flash a bar.
    if (connection.status === "connecting") {
      if (connection.attempt > 0) text.textContent = "Connecting to the Khula core\u2026";
      return;
    }
    bar.hidden = false;
    retry.hidden = connection.status === "no-token";
    if (connection.status === "no-token") {
      text.textContent = "This page needs the full address that Khula printed when it started, including the part after #. Open that address, or start Khula again.";
      announceUrgent(text.textContent);
      return;
    }
    const draw = (): void => {
      const seconds = Math.max(0, Math.ceil((connection.retryAt - Date.now()) / 1000));
      text.textContent = connection.refused
        ? "The Khula core does not accept this window. It was probably restarted: open the new address it printed."
        : `Connection to the Khula core lost. Trying again ${seconds ? `in ${seconds} s` : "now"}. Unsaved text in open tabs is kept.`;
    };
    draw();
    clock = setInterval(draw, 500);
    if (!told) announceUrgent(text.textContent ?? "");
    told = true;
  });
  return bar;
}
