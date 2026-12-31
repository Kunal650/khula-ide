/** Where the person writes to the agent, and picks how much it may do. */
import type { AgentMode, NewImage } from "../../shared/protocol.ts";
import { serverOf } from "../../shared/models.ts";
import { fill, h, rovingKeys } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { dataUrl, isImage, prepareImage } from "../lib/images.ts";
import { label } from "../lib/visible.ts";
import { send, setMode, stop } from "../session.ts";
import { attempt, toast } from "../parts/toast.ts";
import { currentMode, projectSwitched, store } from "../state.ts";
import { currentReference } from "./editor.ts";
import { chooseModel } from "./models.ts";
import { openSettings } from "./settings.ts";

export const MODES: { id: AgentMode; name: string; meaning: string }[] = [
  { id: "ask", name: "Ask", meaning: "Asks before every edit and command." },
  { id: "plan", name: "Plan", meaning: "Reads only, until you approve a plan." },
  { id: "auto-edit", name: "Auto-edit", meaning: "Edits files at once. Still asks before commands." },
];

const input = h("textarea", {
  id: "composer", rows: 1, "aria-label": "Message to the agent", "aria-describedby": "composer-hint",
});

function grow(): void {
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight + 2, 220)}px`;
}

const MAX_IMAGES = 6;
/** Sent with the next message. */
let attached: NewImage[] = [];
let preparing = 0;
const thumbs = h("div", { class: "attached", role: "group", "aria-label": "Attached images", hidden: true });

function drawAttached(): void {
  thumbs.hidden = attached.length === 0;
  fill(thumbs, attached.map((image, i) => h("span", { class: "thumb" },
    h("img", { src: dataUrl(image), alt: `Attached image ${i + 1}` }),
    h("button", { type: "button", class: "icon-button", "aria-label": `Remove image ${i + 1}`, title: "Remove", onclick: () => {
      attached = attached.filter((other) => other !== image);
      drawAttached();
      input.focus();
    } }, icon("close", 12)))));
}

async function attach(files: File[]): Promise<void> {
  for (const file of files) {
    if (attached.length + preparing >= MAX_IMAGES) return toast(`A message can hold ${MAX_IMAGES} images at most.`, "error");
    preparing++;
    const image = await attempt(() => prepareImage(file));
    preparing--;
    if (image) attached.push(image);
    drawAttached();
  }
}

async function submit(): Promise<void> {
  const text = input.value.trim();
  const { project } = store.state;
  if ((!text && !attached.length) || !project || input.readOnly || preparing) return;
  input.readOnly = true;
  const images = attached;
  const sent = await send(text, images);
  input.readOnly = false;
  if (sent) {
    input.value = "";
    attached = attached.filter((image) => !images.includes(image));
    drawAttached();
  }
  grow();
  input.focus();
}

export function focusComposer(): void {
  input.focus();
}

/** Suggests a message in a new conversation. Never replaces what the person wrote. */
export function suggest(text: string): void {
  if (input.value || store.state.session) return;
  input.value = text;
  grow();
  input.focus();
}

/** Puts a mention of the open file, or the selected lines, into the message. */
export function mentionCurrent(): void {
  const reference = currentReference();
  if (!reference) return;
  const gap = input.value && !/\s$/.test(input.value) ? " " : "";
  input.value += `${gap}\`${reference}\` `;
  grow();
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

export function focusModes(): void {
  modes.querySelector<HTMLElement>("[tabindex='0']")?.focus();
}

const modes = h("div", { class: "modes", role: "radiogroup", "aria-label": "What the agent may do" });

function renderModes(): void {
  const mode = currentMode();
  const trusted = store.state.project?.trusted ?? false;
  const hadFocus = modes.contains(document.activeElement);
  fill(modes, MODES.map((option) => {
    const blocked = option.id === "auto-edit" && !trusted;
    return h("button", {
      type: "button", role: "radio", "aria-checked": String(mode === option.id), tabindex: mode === option.id ? "0" : "-1",
      disabled: blocked, title: blocked ? "Auto-edit is off in restricted mode" : option.meaning,
      "data-mode": option.id, onclick: () => void setMode(option.id),
      // Radio buttons choose as they receive focus from the arrow keys.
      onfocus: () => { if (currentMode() !== option.id && arrowing) void setMode(option.id); },
    }, option.name);
  }));
  if (hadFocus) focusModes();
}
let arrowing = false;

export function composer(): HTMLElement {
  modes.addEventListener("keydown", () => { arrowing = true; }, true);
  modes.addEventListener("keyup", () => { arrowing = false; }, true);
  rovingKeys(modes, "[role=radio]", "horizontal");
  const meaning = h("span", { class: "mode-meaning", id: "mode-meaning", "aria-live": "polite" });
  const sendButton = h("button", { type: "submit", class: "send", "aria-label": "Send", title: "Send (Enter)" }, icon("send"));
  const stopButton = h("button", { type: "button", class: "send stop", "aria-label": "Stop the agent", title: "Stop the agent", onclick: () => void stop() }, icon("stop"), "Stop");

  input.addEventListener("input", grow);
  input.addEventListener("paste", (event) => {
    const files = [...event.clipboardData?.files ?? []].filter(isImage);
    // Word processors put a picture of the text beside the text.
    if (!files.length || event.clipboardData?.getData("text/plain")) return;
    event.preventDefault();
    void attach(files);
  });
  projectSwitched.on(() => { attached = []; drawAttached(); });
  const picker = h("input", { type: "file", accept: "image/png,image/jpeg,image/gif,image/webp", multiple: true, hidden: true, onchange: () => {
    void attach([...picker.files ?? []]);
    picker.value = "";
  } });
  const attachButton = h("button", { type: "button", class: "icon-button attach", "aria-label": "Attach images", title: "Attach images, or paste one", onclick: () => picker.click() }, icon("image"));
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    void submit();
  });
  store.watch((s) => [s.session?.mode, s.draftMode, s.project?.trusted], () => {
    renderModes();
    meaning.textContent = MODES.find((option) => option.id === currentMode())?.meaning ?? "";
  });
  store.watch((s) => [s.session?.running ?? false], (running) => {
    stopButton.hidden = !running;
    input.placeholder = running ? "Add something while the agent works" : "Ask for a change or a fix";
    grow();
  });
  const setup = h("p", { class: "setup-note" });
  store.watch((s) => [s.settings], (settings) => {
    const missing = settings && settings.model.provider === "anthropic" && !settings.keyedServers.includes(serverOf(settings.model) ?? "");
    setup.hidden = !missing;
    if (missing) fill(setup, "No API key yet. ", h("button", { type: "button", class: "link", onclick: openSettings }, "Connect a model"), " to start.");
  });
  const modelButton = h("button", { type: "button", class: "model-button", "aria-haspopup": "menu", onclick: () => chooseModel(modelButton) });
  store.watch((s) => [s.settings], (settings) => {
    modelButton.hidden = !settings;
    if (!settings) return;
    modelButton.title = "Switch to another model";
    fill(modelButton, h("span", null, label(settings.model.model)), icon("down", 12));
  });
  const form = h("form", { class: "composer", onsubmit: (event) => { event.preventDefault(); void submit(); } },
    h("div", { class: "mode-row" }, modes, modelButton, meaning), setup, thumbs,
    h("div", { class: "composer-box" }, attachButton, picker, input, stopButton, sendButton),
    h("p", { id: "composer-hint", class: "composer-hint" }, h("kbd", null, "Enter"), " to send, ", h("kbd", null, "Shift+Enter"), " for a new line"));
  form.addEventListener("dragover", (event) => { if (event.dataTransfer?.types.includes("Files")) event.preventDefault(); });
  form.addEventListener("drop", (event) => {
    event.preventDefault();
    const files = [...event.dataTransfer?.files ?? []];
    void attach(files.filter(isImage));
    if (files.some((file) => !isImage(file))) toast("Only images can be attached. For a file of the project, write its path.", "error");
  });
  return form;
}
