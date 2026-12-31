/** The first screen: choose a folder to work in. */
import { openProject, openSample } from "../app.ts";
import { fill, h } from "../lib/dom.ts";
import { icon, mark } from "../lib/icons.ts";
import { errorText, rpc } from "../lib/rpc.ts";
import { label } from "../lib/visible.ts";
import { openDialog } from "../parts/dialog.ts";
import { toastError } from "../parts/toast.ts";
import { store } from "../state.ts";
import { suggest } from "./composer.ts";
import { modelReady, setupForm } from "./setup.ts";

const SAMPLE_TASK = "The basket total is wrong when there is more than one of an item. Find out why, fix it, and run the tests with: node --test";

function folderForm(onOpen: () => void): HTMLElement {
  const input = h("input", {
    type: "text", id: "folder-path", placeholder: /Win/.test(navigator.platform) ? "C:\\Users\\you\\my-app" : "/home/you/projects/my-app", autocomplete: "off", spellcheck: "false", "data-autofocus": true,
  });
  const problem = h("p", { class: "problem", role: "alert" });
  const open = (root: string): Promise<void> => attemptOpen(() => openProject(root));
  const attemptOpen = async (action: () => Promise<void>): Promise<void> => {
    problem.textContent = "";
    try {
      await action();
      onOpen();
    } catch (error) {
      problem.textContent = errorText(error);
      input.focus();
    }
  };
  const native = window.khulaDesktop?.pickFolder;
  const recent = h("div", { class: "recent" });
  const drawRecent = (folders: string[]): void => {
    fill(recent, folders.length ? [h("h3", null, "Recent folders"), h("ul", null, folders.map((root) => h("li", null,
      h("button", { type: "button", class: "recent-open", onclick: () => void open(root) },
        h("span", null, label(root.split(/[\\/]/).filter(Boolean).pop() ?? root)), h("small", null, label(root))),
      h("button", { type: "button", class: "icon-button", "aria-label": `Remove ${root} from the list`, title: "Remove from the list", onclick: () => void rpc.call("project.forgetRecent", { root }).then(drawRecent, toastError) }, icon("close", 12)))))] : null);
  };
  // Without the list, a folder can still be opened.
  rpc.call("project.recent", {}).then(drawRecent, () => {});
  return h("div", { class: "folder-form" },
    native ? h("button", { type: "button", class: "button button-primary button-large", onclick: async () => {
      const root = await native().catch((error: unknown) => { problem.textContent = errorText(error); return null; });
      if (root) void open(root);
    } }, icon("folderOpen"), "Choose a folder\u2026") : null,
    h("form", { onsubmit: (event) => { event.preventDefault(); if (input.value.trim()) void open(input.value.trim()); } },
      h("label", { for: "folder-path" }, native ? "Or type its full path" : "Full path of a folder on this computer"),
      h("div", { class: "row" }, input, h("button", { type: "submit", class: `button ${native ? "" : "button-primary"}` }, "Open folder")),
      problem),
    h("p", { class: "sample" }, "No project at hand? ", h("button", { type: "button", class: "link", onclick: () => void attemptOpen(async () => {
      await openSample();
      suggest(SAMPLE_TASK);
    }) }, "Try a small sample project"), ". It has one bug for the agent to find."),
    recent);
}

export function openFolderDialog(): void {
  const { close } = openDialog({ title: "Open a folder", body: [folderForm(() => close())] });
}

/** Shown while no project is open. */
export function welcomeScreen(): HTMLElement {
  const slot = h("div");
  const model = h("section", { class: "welcome-model", hidden: true, "aria-label": "AI model" });
  const screen = h("main", { class: "welcome", hidden: true },
    h("div", { class: "welcome-inner" },
      h("div", { class: "welcome-mark" }, mark(132)),
      h("div", null, h("h1", null, "Khula"),
        h("p", { class: "lead" }, "An open source code editor with an AI agent that shows every step it takes."),
        model, slot)));
  store.watch((s) => [s.loaded && !s.project], (show) => {
    screen.hidden = !show;
    if (show) {
      fill(slot, folderForm(() => undefined));
      slot.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    }
  });
  // Only for someone who has no model yet. Without one, the editor still works.
  store.watch((s) => [s.loaded && !s.project && s.settings !== null && !modelReady(s.settings)], (needed) => {
    if (needed === !model.hidden) return;
    model.hidden = !needed;
    fill(model, needed ? [h("h2", null, "1. Connect an AI model"), setupForm(() => slot.querySelector<HTMLElement>("button, input")?.focus()), h("h2", null, "2. Open a folder")] : null);
  });
  return screen;
}
