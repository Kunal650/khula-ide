/** The line at the bottom: where you are, which model, what it costs. */
import { refreshGit } from "../app.ts";
import { runCommand } from "../commands.ts";
import { fill, h } from "../lib/dom.ts";
import type { Child } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { rpc } from "../lib/rpc.ts";
import { label } from "../lib/visible.ts";
import { announce, announceUrgent } from "../parts/announce.ts";
import { currentMode, store } from "../state.ts";
import { focusModes, MODES } from "./composer.ts";
import { openSettings } from "./settings.ts";
import { openTrustPrompt } from "./trust.ts";

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const full = new Intl.NumberFormat("en");

const item = (name: string, run: () => void, ...content: Child[]): HTMLElement =>
  h("button", { type: "button", class: "status-item", title: name, onclick: run }, content);

export function statusBar(): HTMLElement {
  const left = h("div", { class: "status-side" });
  const right = h("div", { class: "status-side" });
  store.watch((s) => [s.project, s.git], (project, git) => {
    if (!project) return fill(left);
    fill(left,
      item(`${project.root}. Open another folder`, () => runCommand("open-folder"), icon("files", 14), label(project.name)),
      project.trusted ? null : h("button", { type: "button", class: "status-item status-restricted", title: "Commands, terminal, Git and auto-edit are off", onclick: openTrustPrompt }, icon("lock", 13), "Restricted mode"),
      git?.isRepo ? item(`${git.files.length} changed files`, () => { void refreshGit(); runCommand("show-git"); },
        icon("branch", 14), label(git.branch ?? "no branch"), git.files.length ? h("span", { class: "count" }, git.files.length) : null) : null,
      item("Show or hide the terminal", () => runCommand("toggle-terminal"), icon("terminal", 14), "Terminal"));
  });
  store.watch((s) => [s.cursor, s.settings, s.session, s.draftMode], (cursor, settings, session, _draftMode) => {
    const usage = session?.usage;
    const total = usage ? usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens : 0;
    const cost = usage?.estimatedCostUsd;
    const detail = usage ? `Input ${full.format(usage.inputTokens)}, output ${full.format(usage.outputTokens)}, cache read ${full.format(usage.cacheReadTokens)}, cache write ${full.format(usage.cacheWriteTokens)} tokens. ${cost === null ? "The price of this model is not known." : "The cost is an estimate."} Open the activity log` : "";
    fill(right,
      cursor ? h("span", { class: "status-item status-plain" }, `Line ${cursor.line}, column ${cursor.column}`) : null,
      usage && total ? item(detail, () => runCommand("activity"), `${compact.format(total)} tokens`,
        h("span", { class: "cost" }, typeof cost === "number" ? `about $${cost.toFixed(cost < 1 ? 3 : 2)}` : "cost unknown")) : null,
      item("Choose how much the agent may do", focusModes, MODES.find((mode) => mode.id === currentMode())?.name ?? ""),
      settings ? item("Model settings", openSettings, settings.model.model ? label(settings.model.model) : "No model") : null);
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
