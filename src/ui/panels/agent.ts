/** The agent panel: conversation, requests for approval, changed files and composer. */
import { fill, h } from "../lib/dom.ts";
import type { Child } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { label } from "../lib/visible.ts";
import { confirmDanger } from "../parts/dialog.ts";
import { newSession, stopProcess, undo } from "../session.ts";
import { currentAgent, store, transcript } from "../state.ts";
import { openActivity } from "./activity.ts";
import { composer, focusComposer } from "./composer.ts";
import { openFile } from "./editor.ts";
import { permissionCard } from "./permission.ts";
import { modelReady, openSetup } from "./setup.ts";
import { sessionsView } from "./sessions.ts";
import { scrollToEnd, stickToEnd, transcriptView } from "./transcript.ts";

const requests = h("div", { class: "requests" });
const cards = new Map<string, HTMLElement>();

/** Moves to the oldest request that is waiting. */
export function focusRequest(): void {
  const card = requests.querySelector<HTMLElement>(".card");
  card?.scrollIntoView({ block: "start" });
  card?.focus({ preventScroll: true });
}

function renderRequests(): void {
  const pending = store.state.session?.pending ?? [];
  const waiting = new Set(pending.map((request) => request.id));
  for (const [id, card] of cards) {
    if (waiting.has(id)) continue;
    const hadFocus = card.contains(document.activeElement);
    card.remove();
    cards.delete(id);
    if (hadFocus) focusComposer();
  }
  for (const request of pending) {
    if (cards.has(request.id)) continue;
    const card = permissionCard(request);
    cards.set(request.id, card);
    requests.append(card);
  }
  stickToEnd();
}

function confirmUndo(title: string, count: number, who: string, yes: string, about: Child[] = []): Promise<boolean> {
  const one = count === 1;
  return confirmDanger(title, [
    ...about,
    h("p", null, `This puts ${one ? "1 file" : `${count} files`} back to how ${one ? "it was" : "they were"} before ${who} changed ${one ? "it" : "them"}. Your own later edits to ${one ? "that file" : "those files"} are lost too.`),
    h("p", null, h("strong", null, "Side effects of commands are not undone"), ": files they wrote, packages they installed and anything they sent stay as they are."),
  ], yes);
}

function changedFiles(): HTMLElement {
  const strip = h("details", { class: "changed" });
  store.watch((s) => [s.session?.changedFiles, s.session?.lastChange, s.session?.running], (files, last, running) => {
    strip.hidden = !files?.length;
    if (!files?.length) return;
    const count = files.length === 1 ? "1 file" : `${files.length} files`;
    fill(strip,
      h("summary", null, `Agent changed ${count}`),
      h("ul", null, files.map((file) => h("li", null,
        h("button", { type: "button", class: "file-link", onclick: () => void openFile(file.path) }, label(file.path)),
        file.created ? h("small", null, "new") : null))),
      h("div", { class: "row" },
        // With one request, both would do the same.
        last?.earlier ? h("button", { type: "button", class: "button button-small", disabled: running, title: running ? "Stop the agent first" : null, onclick: async () => {
          if (await confirmUndo("Undo the last request?", last.files.length, "that request", "Undo last request", [
            last.request ? h("p", null, "The request: ", h("q", null, label(last.request))) : null,
            h("ul", null, last.files.map((file) => h("li", null, h("code", null, label(file.path))))),
          ])) await undo("last");
        } }, icon("undo", 14), "Undo last request") : null,
        h("button", { type: "button", class: "button button-small", disabled: running, title: running ? "Stop the agent first" : null, onclick: async () => {
          if (await confirmUndo("Undo all agent edits?", files.length, "the agent", "Undo all edits")) await undo("all");
        } }, icon("undo", 14), "Undo all agent edits")));
  });
  return strip;
}

/** What the agent started and is still running, with a way to end it. */
function processes(): HTMLElement {
  const list = h("ul", { class: "processes", "aria-label": "Running processes" });
  store.watch((s) => [s.session?.processes], (running) => {
    list.hidden = !running?.length;
    fill(list, (running ?? []).map((process) => h("li", null,
      h("span", { class: "tool-dot", "aria-hidden": "true" }), h("span", null, "Running: "), h("code", null, label(process.command)),
      h("button", { type: "button", class: "button button-small", "aria-label": `Stop ${process.command}`, onclick: () => void stopProcess(process.id) }, "Stop"))));
  });
  return list;
}

export function agentPanel(): HTMLElement {
  const title = h("h2", { class: "panel-title" });
  const conversation = h("div", { class: "conversation", tabindex: "-1" });
  const intro = h("div", { class: "agent-intro" });
  const workingText = h("span", null, "Working\u2026");
  const working = h("p", { class: "working" }, h("span", { class: "tool-dot", "aria-hidden": "true" }), workingText);
  let since = 0;
  setInterval(() => {
    const seconds = Math.floor((Date.now() - since) / 1000);
    if (!working.hidden && seconds >= 5) workingText.textContent = `Working\u2026 ${seconds} s`;
  }, 1000);
  const jump = h("button", { type: "button", class: "jump", onclick: () => { scrollToEnd(); focusRequest(); } }, icon("warn", 14), "The agent is waiting for your approval");
  const elsewhere = h("button", { type: "button", class: "jump", onclick: () => toggle(true) });
  const sessions = sessionsView(() => { toggle(false); focusComposer(); });
  const listButton = h("button", { type: "button", class: "icon-button", "aria-label": "Sessions", title: "Sessions", "aria-expanded": "false", onclick: () => toggle(Boolean(sessions.element.hidden)) }, icon("history"));
  const toggle = (open: boolean): void => {
    sessions.element.hidden = !open;
    main.hidden = open;
    listButton.setAttribute("aria-expanded", String(open));
    if (open) sessions.show();
  };

  conversation.append(intro, transcriptView(conversation), requests, working);
  const main = h("div", { class: "agent-main" }, conversation, jump, elsewhere, processes(), changedFiles(), composer());

  const updateJump = (): void => {
    const card = requests.querySelector(".card");
    const box = conversation.getBoundingClientRect();
    const place = card?.getBoundingClientRect();
    jump.hidden = !place || (place.top < box.bottom - 40 && place.bottom > box.top + 40);
  };

  store.watch((s) => [s.session?.title, s.session?.id], (name, _id) => fill(title, name ? label(name) : "New session"));
  store.watch((s) => [s.session?.pending], () => {
    renderRequests();
    updateJump();
  });
  store.watch((s) => [s.session?.running ?? false, s.session?.pending.length ?? 0], (running, pending) => {
    working.hidden = !running || pending > 0;
    since = Date.now();
    workingText.textContent = "Working\u2026";
    stickToEnd();
  });
  store.watch((s) => [s.waitingElsewhere], (waiting) => {
    const count = Object.values(waiting).filter((n) => n > 0).length;
    elsewhere.hidden = count === 0;
    fill(elsewhere, icon("warn", 14), count === 1 ? "Another session needs approval" : `${count} other sessions need approval`);
  });
  conversation.addEventListener("scroll", updateJump);
  const updateIntro = (): void => {
    const { project, settings } = store.state;
    intro.hidden = transcript.items.length > 0 || Boolean(store.state.session?.pending.length);
    const agent = currentAgent();
    if (agent !== null) {
      return fill(intro, h("h3", null, "Work with ", label(agent)),
        h("p", null, "It is a program of its own with your rights, its own model and its own bill. Khula shows what it says and does, and asks you when it asks. What it does without asking, Khula can neither stop nor undo."),
        h("p", null, "For Khula\u2019s own agent, pick a model in the menu below."));
    }
    if (settings && !modelReady(settings)) {
      return fill(intro, h("h3", null, "Connect an AI model"),
        h("p", null, "The agent needs one before it can work: Claude, Gemini, OpenAI, or a free one on this computer."),
        h("button", { type: "button", class: "button button-primary", onclick: openSetup }, "Choose a model"));
    }
    fill(intro, h("h3", null, "What are we building?"),
      h("p", null, "The agent reads your project, suggests changes and shows each one before it happens. Every request it sends is in the ",
        h("button", { type: "button", class: "link", onclick: openActivity }, "activity log"), "."),
      project?.instructionsFile ? h("p", null, "It will follow the instructions in ",
        h("button", { type: "button", class: "file-link", onclick: () => void openFile(project.instructionsFile ?? "") }, label(project.instructionsFile)), ".") : null);
  };
  transcript.changed.on(updateIntro);
  store.watch((s) => [s.project, s.settings, s.session?.pending, s.session?.agent, s.draftAgent], updateIntro);

  return h("div", { class: "panel" },
    h("header", { class: "panel-head" }, title, h("div", { class: "tools" },
      h("button", { type: "button", class: "icon-button", "aria-label": "New session", title: "New session", onclick: () => { newSession(); toggle(false); focusComposer(); } }, icon("plus")),
      listButton,
      h("button", { type: "button", class: "icon-button", "aria-label": "Activity log", title: "Activity log", onclick: openActivity }, icon("log")))),
    sessions.element, main);
}
