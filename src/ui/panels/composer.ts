/** Where the person writes to the agent, and picks how much it may do. */
import type { AgentMode, NewFile, NewImage } from "../../shared/protocol.ts";
import { serverOf } from "../../shared/models.ts";
import { holdsPrivateKey, isSecretFile } from "../../shared/secret-files.ts";
import { lengthOf, MAX_FILES, readTextFile } from "../lib/attach.ts";
import { fill, h, rovingKeys } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { dataUrl, isImage, prepareImage } from "../lib/images.ts";
import { label } from "../lib/visible.ts";
import { send, setMode, stop } from "../session.ts";
import { choose } from "../parts/dialog.ts";
import { attempt, toast } from "../parts/toast.ts";
import { currentAgent, currentMode, projectSwitched, store } from "../state.ts";
import { currentReference } from "./editor.ts";
import { chooseModel } from "./models.ts";
import { openSettings } from "./settings.ts";
import { pickSkill } from "./skills.ts";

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
let attachedFiles: NewFile[] = [];
let preparing = 0;
const thumbs = h("div", { class: "attached", role: "group", "aria-label": "Attached to this message", hidden: true });

function drawAttached(): void {
  thumbs.hidden = attached.length + attachedFiles.length === 0;
  fill(thumbs, attached.map((image, i) => h("span", { class: "thumb" },
    h("img", { src: dataUrl(image), alt: `Attached image ${i + 1}` }),
    h("button", { type: "button", class: "icon-button", "aria-label": `Remove image ${i + 1}`, title: "Remove", onclick: () => {
      attached = attached.filter((other) => other !== image);
      drawAttached();
      input.focus();
    } }, icon("close", 12)))), attachedFiles.map((file) => h("span", { class: "file-chip" }, icon("file", 14),
    h("span", null, label(file.name)), h("small", null, lengthOf(file)),
    h("button", { type: "button", class: "icon-button", "aria-label": `Remove ${file.name}`, title: "Remove", onclick: () => {
      attachedFiles = attachedFiles.filter((other) => other !== file);
      drawAttached();
      input.focus();
    } }, icon("close", 12)))));
}

/** What the agent asks before it reads such a file, the person is asked here. */
const mayAttach = async (file: NewFile): Promise<boolean> => !(isSecretFile(file.name) || holdsPrivateKey(file.text))
  || (await choose("Attach a file that may hold passwords?", [
    h("p", null, h("code", { class: "path" }, label(file.name))),
    h("p", null, "Files like this usually hold passwords or keys. Its whole text would go to the model server and stay in this session."),
  ], [{ value: "no", label: "Leave it out" }, { value: "yes", label: "Attach it", style: "danger" }])) === "yes";

async function attachFile(file: File): Promise<void> {
  if (attachedFiles.length >= MAX_FILES) return toast(`A message can hold ${MAX_FILES} files at most.`, "error");
  const { project } = store.state;
  preparing++;
  try {
    const read = await attempt(() => readTextFile(file));
    if (read && await mayAttach(read) && project?.root === store.state.project?.root) attachedFiles.push(read);
  } finally {
    preparing--;
  }
  drawAttached();
}

async function attach(files: File[]): Promise<void> {
  for (const file of files) {
    if (!isImage(file) || file.type === "image/svg+xml") { await attachFile(file); continue; }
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
  if ((!text && !attached.length && !attachedFiles.length) || !project || input.readOnly || preparing) return;
  input.readOnly = true;
  const images = attached;
  const files = attachedFiles;
  const sent = await send(text, images, files);
  input.readOnly = false;
  if (sent) {
    input.value = "";
    attached = attached.filter((image) => !images.includes(image));
    attachedFiles = attachedFiles.filter((file) => !files.includes(file));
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

/** Begins the message with the name of a skill, and keeps what was written. */
export function useSkill(name: string): void {
  input.value = name + input.value.replace(/^\/[\w.-]*\s*/, "");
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
  // An outside agent has modes of its own, which Khula cannot hold it to.
  const offered = MODES.filter(({ id }) => id !== "plan" || currentAgent() === null);
  fill(modes, offered.map((option) => {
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

  input.addEventListener("input", (event) => {
    grow();
    // Only when it is typed as the first character: a pasted path is no question for skills.
    if (input.value === "/" && (event as InputEvent).inputType === "insertText") void pickSkill(useSkill, true);
  });
  input.addEventListener("paste", (event) => {
    const files = [...event.clipboardData?.files ?? []];
    // Word processors put a picture of the text beside the text.
    if (!files.length || event.clipboardData?.getData("text/plain")) return;
    event.preventDefault();
    void attach(files);
  });
  projectSwitched.on(() => { attached = []; attachedFiles = []; drawAttached(); });
  const picker = h("input", { type: "file", multiple: true, hidden: true, onchange: () => {
    void attach([...picker.files ?? []]);
    picker.value = "";
  } });
  const attachButton = h("button", { type: "button", class: "icon-button attach", "aria-label": "Attach images or text files", title: "Attach images or text files", onclick: () => picker.click() }, icon("clip"));
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    void submit();
  });
  store.watch((s) => [s.session?.mode, s.draftMode, s.project?.trusted, s.session?.agent, s.draftAgent], () => {
    renderModes();
    const agent = currentAgent();
    meaning.textContent = agent === null ? MODES.find((option) => option.id === currentMode())?.meaning ?? ""
      : currentMode() === "auto-edit" ? `Says yes when ${agent} asks to edit files here.` : `Shows you what ${agent} asks for.`;
  });
  store.watch((s) => [s.session?.running ?? false], (running) => {
    stopButton.hidden = !running;
    input.placeholder = running ? "Add something while the agent works" : "Ask for a change or a fix";
    grow();
  });
  const setup = h("p", { class: "setup-note" });
  store.watch((s) => [s.settings, s.session?.agent, s.draftAgent], (settings, _agent, _draft) => {
    const missing = settings && currentAgent() === null && settings.model.provider === "anthropic" && !settings.keyedServers.includes(serverOf(settings.model) ?? "");
    setup.hidden = !missing;
    if (missing) fill(setup, "No API key yet. ", h("button", { type: "button", class: "link", onclick: openSettings }, "Connect a model"), " to start.");
  });
  const modelButton = h("button", { type: "button", class: "model-button", "aria-haspopup": "menu", onclick: () => chooseModel(modelButton) });
  store.watch((s) => [s.settings, s.session?.agent, s.draftAgent], (settings, _agent, _draft) => {
    modelButton.hidden = !settings;
    if (!settings) return;
    modelButton.title = settings.outsideAgents.length ? "Switch to another model or agent" : "Switch to another model";
    fill(modelButton, h("span", null, label(currentAgent() ?? settings.model.model)), icon("down", 12));
  });
  const form = h("form", { class: "composer", onsubmit: (event) => { event.preventDefault(); void submit(); } },
    h("div", { class: "mode-row" }, modes, modelButton, meaning), setup, thumbs,
    h("div", { class: "composer-box" }, attachButton, picker, input, stopButton, sendButton),
    h("p", { id: "composer-hint", class: "composer-hint" }, h("kbd", null, "Enter"), " to send, ", h("kbd", null, "Shift+Enter"), " for a new line"));
  form.addEventListener("dragover", (event) => { if (event.dataTransfer?.types.includes("Files")) event.preventDefault(); });
  form.addEventListener("drop", (event) => {
    event.preventDefault();
    void attach([...event.dataTransfer?.files ?? []]);
  });
  return form;
}
