/** Cards that ask before the agent changes a file, runs a command, uses an MCP tool or starts a plan. */
import type { DiffHunk, PermissionReply, PermissionRequest } from "../../shared/protocol.ts";
import { fill, h, uid } from "../lib/dom.ts";
import type { Child } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import type { IconName } from "../lib/icons.ts";
import { renderMarkdown, renderSource } from "../lib/markdown.ts";
import { concerns } from "../../shared/reveal.ts";
import { sandboxText } from "../../shared/sandbox.ts";
import { exact, label } from "../lib/visible.ts";
import { reply } from "../session.ts";
import { openDiff, openFile } from "./editor.ts";

type Of<K extends PermissionRequest["kind"]> = Extract<PermissionRequest, { kind: K }>;

/** A click meant for the card before must not approve this one. */
const ARM_DELAY_MS = 500;
/** Longer hunks start folded, and the card says how much is folded. */
const LINES_SHOWN = 80;

/** Says in words what the reader could miss in the text. */
function warnings(text: string): HTMLElement | null {
  const { hidden, lookalikes } = concerns(text);
  if (!hidden.length && !lookalikes.length) return null;
  return h("div", { class: "card-warning" }, icon("warn"), h("div", null,
    hidden.length ? h("p", null, "Contains characters that are normally invisible, marked in the text: ", hidden.slice(0, 8).join(", "), hidden.length > 8 ? ` and ${hidden.length - 8} more` : "", ".") : null,
    lookalikes.length ? h("p", null, "Contains characters outside plain English text, which can imitate ordinary letters: ", h("bdi", { class: "lookalikes" }, lookalikes.slice(0, 24).join(" ")), ".") : null));
}

interface CardOptions {
  request: PermissionRequest;
  icon: IconName;
  title: string;
  body: Child[];
  /** Buttons that approve something; they are held back for a moment. */
  approve: HTMLButtonElement[];
  extra?: Child[];
  denyLabel: string;
  denyPlaceholder: string;
}

function card(options: CardOptions): HTMLElement {
  const titleId = uid("card");
  const { request, approve } = options;
  const feedback = h("textarea", { rows: 2, placeholder: options.denyPlaceholder, "aria-label": options.denyPlaceholder });
  const deny = h("button", { type: "button", class: "button", onclick: () => {
    denyBox.hidden = false;
    deny.hidden = true;
    feedback.focus({ preventScroll: true });
    denyBox.scrollIntoView({ block: "nearest" });
  } }, `${options.denyLabel}\u2026`);
  const sendDeny = (): void => {
    const text = feedback.value.trim();
    void answer(element, request, text ? { decision: "deny", feedback: text } : { decision: "deny" });
  };
  feedback.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); sendDeny(); }
    if (event.key === "Escape") { denyBox.hidden = true; deny.hidden = false; deny.focus(); }
  });
  const denyBox = h("div", { class: "deny-box", hidden: true }, feedback,
    h("button", { type: "button", class: "button button-small", onclick: sendDeny }, options.denyLabel));
  const element = h("section", { class: `card card-${request.kind}`, "aria-labelledby": titleId, tabindex: "-1", "data-request": request.id },
    h("header", null, icon(options.icon), h("h3", { id: titleId }, options.title)),
    options.body,
    h("div", { class: "card-actions" }, approve, deny, options.extra),
    denyBox);
  for (const button of approve) button.disabled = true;
  setTimeout(() => {
    if (element.dataset["sent"]) return;
    for (const button of approve) button.disabled = false;
    element.dispatchEvent(new Event("armed"));
  }, ARM_DELAY_MS);
  return element;
}

async function answer(element: HTMLElement, request: PermissionRequest, decision: PermissionReply): Promise<void> {
  if (element.dataset["sent"]) return;
  element.dataset["sent"] = "true";
  const controls = [...element.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input, textarea")];
  const before = controls.map((control) => control.disabled);
  for (const control of controls) control.disabled = true;
  if (!(await reply(request.id, decision))) {
    delete element.dataset["sent"];
    controls.forEach((control, i) => { control.disabled = before[i] ?? false; });
  }
}

const button = (text: string, run: () => void, primary = false): HTMLButtonElement =>
  h("button", { type: "button", class: `button ${primary ? "button-primary" : ""}`, onclick: run }, text);

function commandCard(request: Of<"command">): HTMLElement {
  const allow = (decision: "allow" | "allow-always") => () => void answer(element, request, { decision });
  const outside = request.sandbox === "outside";
  const lines = request.command.split("\n").length;
  const element = card({
    request, icon: "terminal", title: request.keepsRunning ? "Start this and keep it running?" : "Run this command?",
    body: [
      request.reason ? h("p", { class: "card-reason" }, h("span", null, "The agent\u2019s reason: "), label(request.reason)) : null,
      request.keepsRunning ? h("p", { class: "card-reason" }, "It runs until you or the agent stop it, or Khula closes.") : null,
      lines > 1 ? h("p", { class: "card-reason" }, `${lines} lines, all shown.`) : null,
      h("pre", { class: "exact command", "aria-label": "Command", tabindex: "0" }, exact(request.command)),
      outside ? h("div", { class: "card-warning" }, icon("warn"), h("div", null, sandboxText("outside")))
        : request.sandbox ? h("p", { class: "card-reason" }, sandboxText(request.sandbox)) : null,
      warnings(request.command),
    ],
    approve: [button(request.keepsRunning ? "Start" : "Run once", allow("allow"), true), ...(outside ? [] : [button("Always allow this command", allow("allow-always"))])],
    denyLabel: "Deny", denyPlaceholder: "What should the agent do instead? (optional)",
  });
  return element;
}

function mcpCard(request: Of<"mcp">): HTMLElement {
  const allow = (decision: "allow" | "allow-always") => () => void answer(element, request, { decision });
  const input = JSON.stringify(request.input ?? {}, null, 2);
  const element = card({
    request, icon: "send", title: "Use this MCP tool?",
    body: [
      h("p", { class: "card-path" }, h("code", null, label(request.tool)), h("span", null, "on the server ", h("code", null, label(request.server)))),
      request.description
        ? h("p", { class: "card-reason card-said", tabindex: "0", role: "group", "aria-label": "Description by the server" }, h("span", null, "The server says: "), label(request.description))
        : h("p", { class: "card-reason" }, "The server does not say what this tool does."),
      h("p", { class: "card-reason" }, "This input, shown in full, is sent to the server:"),
      h("pre", { class: "exact command", "aria-label": "Input", tabindex: "0" }, exact(input)),
      warnings(`${request.tool}\n${input}`),
    ],
    approve: [button("Run once", allow("allow"), true), button("Always allow this tool", allow("allow-always"))],
    denyLabel: "Deny", denyPlaceholder: "What should the agent do instead? (optional)",
  });
  return element;
}

function readCard(request: Of<"read">): HTMLElement {
  const element = card({
    request, icon: "warn", title: "Let the agent read this file?",
    body: [
      h("p", { class: "card-path" }, h("code", null, label(request.path))),
      h("p", { class: "card-reason" }, request.reason === "name" ? "Files with this name usually hold passwords or keys." : "This file holds a private key.",
        " If you allow it, its content is sent to ", h("code", null, label(request.server)), " and stays in this session."),
      warnings(request.path),
    ],
    approve: [button("Allow once", () => void answer(element, request, { decision: "allow" }))],
    denyLabel: "Deny", denyPlaceholder: "What should the agent do instead? (optional)",
  });
  return element;
}

/** All that the agent says about it. Khula only adds what it knows: the folder, and where a change would go. */
function agentCard(request: Of<"agent">): HTMLElement {
  const { agent, about, title, command, fromTitle, changes, input, options } = request;
  const signIn = about === "sign-in";
  const changed = changes.map(({ path, isNewFile, outside, hunks }) => h("div", null,
    h("p", { class: "card-path" }, h("code", null, label(path)), h("span", null, isNewFile ? "new file" : ""), outside ? h("strong", null, "not a file of this project") : null),
    hunks.map((hunk) => h("div", { class: "hunk" }, h("div", { class: "diff" }, hunkLines(hunk))))));
  const element = card({
    request, icon: signIn ? "warn" : command === undefined ? "edit" : "terminal",
    title: signIn ? `Sign in to ${agent}?` : command !== undefined ? `Let ${agent} run this command?` : changes.length > 0 ? `Let ${agent} change ${changes.length === 1 ? "this file" : "these files"}?` : `Let ${agent} do this?`,
    body: signIn ? [
      h("p", { class: "card-reason card-said" }, label(title)),
      h("p", { class: "card-reason" }, "The agent signs in by itself. It may open a page in your browser. Khula does not see the account."),
    ] : [
      command === title ? null : h("p", { class: "card-reason card-said" }, h("span", null, "The agent says: "), label(title)),
      command === undefined ? null : h("pre", { class: "exact command", "aria-label": "Command", tabindex: "0" }, exact(command)),
      changed,
      input && !changes.length ? h("details", { open: command === undefined }, h("summary", null, "More that the agent says"), h("pre", { class: "exact command", "aria-label": "More that the agent says", tabindex: "0" }, exact(input))) : null,
      fromTitle ? h("p", { class: "card-reason" }, `${agent} gives this only as a title. A long command can be just described here, and then your deny rules cannot see it.`) : null,
      h("p", { class: "card-reason" }, `${agent} then does it by itself. Khula cannot check that it does just this.`),
      warnings([title, command ?? "", input, ...changes.flatMap(({ path, hunks }) => [path, ...hunks.flatMap((hunk) => hunk.lines.filter((line) => line.startsWith("+")).map((line) => line.slice(1)))])].join("\n")),
      options.some(({ always }) => always) ? h("p", { class: "card-reason" }, "With an answer marked \u201cnot asked again\u201d, the agent decides for itself what is alike.") : null,
    ],
    approve: options.map(({ id, label: text, always }, i) => {
      const control = button("", () => void answer(element, request, { decision: "allow", option: id }), i === 0 && !always);
      fill(control, label(text), always ? h("small", null, " (not asked again)") : null);
      return control;
    }),
    denyLabel: "Deny", denyPlaceholder: "What should the agent do instead? (optional)",
  });
  return element;
}

function webCard(request: Of<"web">): HTMLElement {
  const allow = (decision: "allow" | "allow-always") => () => void answer(element, request, { decision });
  const plain = request.url.startsWith("http://");
  const element = card({
    request, icon: "send", title: "Read this web page?",
    body: [
      request.reason ? h("p", { class: "card-reason" }, h("span", null, "The agent\u2019s reason: "), label(request.reason)) : null,
      h("pre", { class: "exact command", "aria-label": "Address", tabindex: "0" }, exact(request.url)),
      h("p", { class: "card-reason" }, "The whole address is sent to ", h("code", null, label(request.host)), ", without cookies. What the page says goes to the model.",
        plain ? " The connection is not encrypted." : ""),
      warnings(request.url),
    ],
    approve: [button("Read once", allow("allow"), true), plain ? null : button("Always allow this site", allow("allow-always"))].filter((control) => control !== null),
    denyLabel: "Deny", denyPlaceholder: "What should the agent do instead? (optional)",
  });
  return element;
}

function spendingCard(request: Of<"spending">): HTMLElement {
  const money = (amount: number): string => `$${amount.toFixed(2)}`;
  const element = card({
    request, icon: "warn", title: "Go on spending?",
    body: [
      h("p", { class: "card-reason" }, "This session has cost about ", h("strong", null, money(request.spentUsd)), `, and your limit is ${money(request.limitUsd)}.`),
      h("p", { class: "card-reason" }, `If you go on, the agent asks again after another ${money(request.limitUsd)}. The costs are Khula\u2019s estimate. What counts is the bill of the provider.`),
    ],
    approve: [button("Go on", () => void answer(element, request, { decision: "allow" }), true)],
    denyLabel: "Stop here", denyPlaceholder: "Something for the agent to know next time? (optional)",
  });
  return element;
}

function planCard(request: Of<"plan">): HTMLElement {
  const text = h("div", { class: "prose plan-text" });
  const draw = (source: boolean): void =>
    fill(text, source ? renderSource(request.plan) : renderMarkdown(request.plan, { showAddresses: true, openFile: (path) => void openFile(path) }));
  draw(false);
  const sourceButton = h("button", { type: "button", class: "link", "aria-pressed": "false", onclick: () => {
    const on = sourceButton.getAttribute("aria-pressed") !== "true";
    sourceButton.setAttribute("aria-pressed", String(on));
    draw(on);
  } }, "Show exact text");
  const element = card({
    request, icon: "log", title: "Approve this plan?",
    body: [text, warnings(request.plan)],
    approve: [button("Approve plan", () => void answer(element, request, { decision: "allow" }), true)],
    extra: [sourceButton],
    denyLabel: "Revise", denyPlaceholder: "What should change in the plan?",
  });
  return element;
}

function hunkLines(hunk: DiffHunk): HTMLElement[] {
  let oldLine = hunk.oldStart;
  let newLine = hunk.newStart;
  return hunk.lines.map((line) => {
    const sign = line[0] ?? " ";
    const kind = { "+": "added", "-": "removed", "\\": "meta" }[sign] ?? "same";
    const row = h("div", { class: `diff-line diff-${kind}` },
      h("span", { class: "gutter", "aria-hidden": "true" }, sign === "+" || sign === "\\" ? "" : oldLine),
      h("span", { class: "gutter", "aria-hidden": "true" }, sign === "-" || sign === "\\" ? "" : newLine),
      h("span", { class: "sign" }, sign === " " ? "\u00a0" : sign),
      h("code", null, exact(line.slice(1))));
    if (sign === "-" || sign === " ") oldLine++;
    if (sign === "+" || sign === " ") newLine++;
    return row;
  });
}

function editCard(request: Of<"edit">): HTMLElement {
  const { hunks, path } = request;
  const accepted = new Set(hunks.map((hunk) => hunk.index));
  const folded = new Map<number, number>();
  const count = (sign: string): number => hunks.reduce((n, hunk) => n + hunk.lines.filter((line) => line.startsWith(sign)).length, 0);
  const foldNote = h("p", { class: "fold-note", role: "status" });
  const updateFold = (): void => {
    const total = [...folded.values()].reduce((a, b) => a + b, 0);
    foldNote.hidden = total === 0;
    foldNote.textContent = `${total} changed or nearby lines are folded above. Accepting includes them.`;
  };

  const hunkView = (hunk: DiffHunk): HTMLElement => {
    const lines = hunkLines(hunk);
    const text = h("div", { class: "diff" }, lines.slice(0, LINES_SHOWN));
    let more: HTMLElement | null = null;
    if (lines.length > LINES_SHOWN) {
      folded.set(hunk.index, lines.length - LINES_SHOWN);
      more = h("button", { type: "button", class: "link diff-more", onclick: () => {
        text.append(...lines.slice(LINES_SHOWN));
        folded.delete(hunk.index);
        more?.remove();
        updateFold();
      } }, `Show ${lines.length - LINES_SHOWN} more lines`);
    }
    const last = hunk.newStart + Math.max(0, hunk.newLines - 1);
    const where = hunk.newLines > 1 ? `Lines ${hunk.newStart}\u2013${last}` : `Line ${hunk.newStart}`;
    return h("div", { class: "hunk" },
      hunks.length > 1 ? h("label", { class: "hunk-head" }, h("input", { type: "checkbox", checked: true, onchange: (event) => {
        if ((event.target as HTMLInputElement).checked) accepted.add(hunk.index); else accepted.delete(hunk.index);
        updateButtons();
      } }), where) : h("div", { class: "hunk-head" }, where),
      text, more);
  };

  const acceptAll = button("Accept all", () => void answer(element, request, { decision: "allow" }), true);
  const acceptSome = button("", () => void answer(element, request, {
    decision: "allow", acceptedHunks: [...accepted].sort((a, b) => a - b),
  }));
  const updateButtons = (): void => {
    acceptSome.hidden = accepted.size === hunks.length || hunks.length < 2;
    acceptSome.disabled = accepted.size === 0 || !armed;
    acceptSome.textContent = `Accept ${accepted.size} of ${hunks.length} changes`;
    // Only one button is the obvious one: whichever matches the checkboxes.
    acceptAll.hidden = !acceptSome.hidden;
    acceptSome.classList.toggle("button-primary", !acceptSome.hidden);
  };
  let armed = false;
  const views = hunks.map(hunkView);
  updateFold();
  const element = card({
    request, icon: "edit", title: request.isNewFile ? "Create this file?" : "Change this file?",
    body: [
      h("p", { class: "card-path" }, h("code", null, label(path)),
        h("span", { class: "plus" }, `+${count("+")}`), h("span", { class: "minus" }, `\u2212${count("-")}`),
        h("button", { type: "button", class: "link", onclick: () => void openDiff({
          key: `request:${request.id}`, path, title: `${path.slice(path.lastIndexOf("/") + 1)} (proposed)`,
          note: "the file now, against what the agent proposes",
          source: async () => ({ before: request.before, after: request.after }),
        }) }, "Open full diff")),
      hunks.length ? views : h("p", { class: "card-reason" }, "The file will be empty."),
      foldNote,
      warnings(path + hunks.flatMap((hunk) => hunk.lines.filter((line) => line.startsWith("+")).map((line) => line.slice(1))).join("\n")),
    ],
    approve: [acceptAll, acceptSome],
    denyLabel: "Reject", denyPlaceholder: "What should the agent do instead? (optional)",
  });
  element.addEventListener("armed", () => { armed = true; updateButtons(); });
  updateButtons();
  return element;
}

export function permissionCard(request: PermissionRequest): HTMLElement {
  switch (request.kind) {
    case "command": return commandCard(request);
    case "plan": return planCard(request);
    case "mcp": return mcpCard(request);
    case "edit": return editCard(request);
    case "read": return readCard(request);
    case "web": return webCard(request);
    case "agent": return agentCard(request);
    case "spending": return spendingCard(request);
  }
}
