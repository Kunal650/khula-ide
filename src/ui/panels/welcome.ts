/** The first screen: choose a folder to work in. */
import { forgetRecent, openProject, recentFolders } from "../app.ts";
import { fill, h } from "../lib/dom.ts";
import { icon, mark } from "../lib/icons.ts";
import { errorText } from "../lib/rpc.ts";
import { label } from "../lib/visible.ts";
import { openDialog } from "../parts/dialog.ts";
import { store } from "../state.ts";

function folderForm(onOpen: () => void): HTMLElement {
  const input = h("input", {
    type: "text", id: "folder-path", placeholder: /Win/.test(navigator.platform) ? "C:\\Users\\you\\my-app" : "/home/you/projects/my-app", autocomplete: "off", spellcheck: "false", "data-autofocus": true,
  });
  const problem = h("p", { class: "problem", role: "alert" });
  const open = async (root: string): Promise<void> => {
    problem.textContent = "";
    try {
      await openProject(root);
      onOpen();
    } catch (error) {
      problem.textContent = errorText(error);
      input.focus();
    }
  };
  const native = window.khulaDesktop?.pickFolder;
  const recent = h("div", { class: "recent" });
  const drawRecent = (): void => {
    const folders = recentFolders();
    fill(recent, folders.length ? [h("h3", null, "Recent folders"), h("ul", null, folders.map((root) => h("li", null,
      h("button", { type: "button", class: "recent-open", onclick: () => void open(root) },
        h("span", null, label(root.split(/[\\/]/).filter(Boolean).pop() ?? root)), h("small", null, label(root))),
      h("button", { type: "button", class: "icon-button", "aria-label": `Remove ${root} from the list`, title: "Remove from the list", onclick: () => { forgetRecent(root); drawRecent(); } }, icon("close", 12)))))] : null);
  };
  drawRecent();
  return h("div", { class: "folder-form" },
    native ? h("button", { type: "button", class: "button button-primary button-large", onclick: async () => {
      const root = await native().catch((error: unknown) => { problem.textContent = errorText(error); return null; });
      if (root) void open(root);
    } }, icon("folderOpen"), "Choose a folder\u2026") : null,
    h("form", { onsubmit: (event) => { event.preventDefault(); if (input.value.trim()) void open(input.value.trim()); } },
      h("label", { for: "folder-path" }, native ? "Or type its full path" : "Full path of a folder on this computer"),
      h("div", { class: "row" }, input, h("button", { type: "submit", class: `button ${native ? "" : "button-primary"}` }, "Open folder")),
      problem),
    recent);
}

export function openFolderDialog(): void {
  const { close } = openDialog({ title: "Open a folder", body: [folderForm(() => close())] });
}

/** Shown while no project is open. */
export function welcomeScreen(): HTMLElement {
  const slot = h("div");
  const screen = h("main", { class: "welcome", hidden: true },
    h("div", { class: "welcome-inner" },
      h("div", { class: "welcome-mark" }, mark(132)),
      h("div", null, h("h1", null, "Khula"),
        h("p", { class: "lead" }, "An open source code editor with an AI agent that shows every step it takes. Open a folder to start."),
        slot)));
  store.watch((s) => [s.loaded && !s.project], (show) => {
    screen.hidden = !show;
    if (show) {
      fill(slot, folderForm(() => undefined));
      slot.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    }
  });
  return screen;
}
