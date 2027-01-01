/** The conversation: messages, tool steps and notices, updated one item at a time. */
import type { NewFile, SentImage, TranscriptItem } from "../../shared/protocol.ts";
import { fill, h, perFrame } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { lengthOf } from "../lib/attach.ts";
import { dataUrl } from "../lib/images.ts";
import { renderMarkdown } from "../lib/markdown.ts";
import { label } from "../lib/visible.ts";
import { rpc } from "../lib/rpc.ts";
import { store, transcript } from "../state.ts";
import { openFile } from "./editor.ts";

type ToolItem = Extract<TranscriptItem, { type: "tool" }>;

const STATUS: Record<ToolItem["status"], string> = {
  running: "Running", done: "Done", error: "Failed", denied: "Denied",
};

/** Tools run one at a time, so a running tool is the one an open request is about. */
const statusText = (item: ToolItem): string =>
  item.status === "running" && store.state.session?.pending.length ? "Waiting for you" : STATUS[item.status];

const list = h("div", { class: "transcript", role: "log", "aria-label": "Conversation", "aria-live": "off" });
const elements = new Map<string, HTMLElement>();
const waiting = new Map<string, TranscriptItem>();

/** Scroll container; set when the panel is built. */
let scroller: HTMLElement;
let pinned = true;

export function scrollToEnd(): void {
  pinned = true;
  scroller.scrollTop = scroller.scrollHeight;
}
/** Keeps the end in view while new text arrives, unless the person scrolled up. */
export function stickToEnd(): void {
  if (pinned) scroller.scrollTop = scroller.scrollHeight;
}

const openRelative = (path: string): void => void openFile(path);

function messageElement(item: Extract<TranscriptItem, { type: "assistant" }>): HTMLElement {
  return h("article", { class: "message message-agent", "aria-label": "Agent" },
    h("div", { class: "prose" }, renderMarkdown(item.text, { openFile: openRelative })));
}

function toolElement(item: ToolItem, previous?: HTMLElement): HTMLElement {
  const wasOpen = (previous instanceof HTMLDetailsElement ? previous : previous?.querySelector("details"))?.open ?? false;
  const detail = h("div", { class: "tool-detail" });
  const draw = (): void => {
    if (detail.firstChild) return;
    const input = typeof item.input === "string" ? item.input : JSON.stringify(item.input, null, 2) ?? "";
    // Other agents often give their input only in the title.
    const given = input && input !== "{}" && input !== "[]";
    fill(detail,
      given ? h("h4", null, `Input to ${item.name}`) : null, given ? h("pre", { tabindex: "0" }, label(input)) : null,
      h("h4", null, "Output"), h("pre", { tabindex: "0" }, item.output ? label(item.output) : item.status === "running" ? "Waiting for output\u2026" : "No output."));
  };
  // What helpers are doing is of interest while they do it, and not much after that.
  const steps = item.name === "ask_helpers" && item.status === "running" && item.output
    ? h("ul", { class: "tool-steps", "aria-label": "What the helpers do" }, item.output.split("\n").map((step) => h("li", null, label(step)))) : null;
  const row = h("details", { class: `tool tool-${item.status}`, open: wasOpen },
    h("summary", null, h("span", { class: "tool-dot", "aria-hidden": "true" }),
      h("span", { class: "tool-title" }, label(item.title)), h("span", { class: "tool-status" }, statusText(item))),
    detail);
  row.addEventListener("toggle", () => { if (row.open) draw(); });
  if (wasOpen) draw();
  return steps ? h("div", null, row, steps) : row;
}

/** The whole text is there, since all of it went to the model. */
function fileElement(file: NewFile): HTMLElement {
  const detail = h("div");
  const row = h("details", { class: "sent-file" },
    h("summary", null, icon("file", 14), h("span", null, label(file.name)), h("small", null, lengthOf(file))), detail);
  row.addEventListener("toggle", () => { if (row.open && !detail.firstChild) detail.append(h("pre", { tabindex: "0" }, label(file.text))); });
  return row;
}

function elementFor(item: TranscriptItem, previous?: HTMLElement): HTMLElement {
  switch (item.type) {
    case "user":
      return h("article", { class: "message message-user", "aria-label": "You" }, h("div", null, item.images ? h("span", { class: "sent-images" }, item.images.map(picture)) : null, item.files?.map(fileElement), label(item.text),
        item.waiting ? h("small", { class: "message-waiting" }, "The agent reads this before its next step") : null));
    case "assistant": return messageElement(item);
    case "tool": return toolElement(item, previous);
    case "notice":
      return h("p", { class: `notice notice-${item.level}` }, item.level === "error" ? icon("warn", 14) : null, h("span", null, label(item.text)));
  }
}

/** Asked for once; the transcript is drawn again often. */
const pictures = new Map<string, Promise<string | null>>();
function picture({ id: image }: SentImage, index: number): HTMLElement {
  const element = h("img", { alt: `Image ${index + 1}` });
  const id = store.state.session?.id;
  if (!pictures.has(image) && id) pictures.set(image, rpc.call("session.image", { id, image }).then(dataUrl, () => null));
  void pictures.get(image)?.then((url) => {
    if (url) element.src = url;
    else { pictures.delete(image); element.replaceWith(h("small", null, "An image that is gone")); }
  });
  return element;
}

function place(item: TranscriptItem): void {
  const previous = elements.get(item.id);
  const hadFocus = previous?.querySelector("summary") === document.activeElement && previous !== undefined;
  const next = elementFor(item, previous);
  elements.set(item.id, next);
  if (previous) previous.replaceWith(next); else list.append(next);
  if (hadFocus) next.querySelector("summary")?.focus();
}

/** An answer is drawn as a whole each time, so drawing it for every word would hold up typing. */
const DRAW_EVERY_MS = 90;
let drawnAt = 0;
let later: ReturnType<typeof setTimeout> | undefined;
const flushSoon = (): void => {
  const left = drawnAt + DRAW_EVERY_MS - performance.now();
  if (left <= 0) return flush();
  later ??= setTimeout(() => { later = undefined; flush(); }, left);
};

const flush = perFrame(() => {
  drawnAt = performance.now();
  for (const item of waiting.values()) place(item);
  waiting.clear();
  stickToEnd();
});

export function transcriptView(scrollContainer: HTMLElement): HTMLElement {
  scroller = scrollContainer;
  scroller.addEventListener("scroll", () => {
    pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48;
  });
  new ResizeObserver(stickToEnd).observe(scroller);
  transcript.changed.on((change) => {
    if (change === "reset") {
      waiting.clear();
      elements.clear();
      fill(list);
      for (const item of transcript.items) place(item);
      scrollToEnd();
    } else {
      waiting.set(change.id, change);
      flushSoon();
    }
  });
  store.watch((s) => [s.session?.pending.length ?? 0], () => {
    for (const item of transcript.items) {
      if (item.type !== "tool" || item.status !== "running") continue;
      const status = elements.get(item.id)?.querySelector(".tool-status");
      if (status) status.textContent = statusText(item);
    }
  });
  store.watch((s) => [s.session?.running ?? false], (running) => list.setAttribute("aria-busy", String(running)));
  return list;
}
