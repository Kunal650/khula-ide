/** Asks whether an unfamiliar folder may run things, in plain words. */
import type { ProjectInfo } from "../../shared/protocol.ts";
import { setTrust } from "../app.ts";
import { h } from "../lib/dom.ts";
import { load, save } from "../lib/storage.ts";
import { label } from "../lib/visible.ts";
import { choose } from "../parts/dialog.ts";
import { store } from "../state.ts";
import { openFolderDialog } from "./welcome.ts";

const answeredKey = (root: string): string => `restricted:${root}`;

/** Why trusting this folder is a bigger step than it looks. */
export const wideText = (project: ProjectInfo): string => (project.tooWide === "drive"
  ? "This is a whole drive, and not one project. Trust would cover every folder on it, also those you have not looked at."
  : "This folder holds your personal files, and not one project. Trust would cover all of them: downloads, documents and the settings of other programs.");

function wideFolderPrompt(project: ProjectInfo): void {
  const { trusted, root } = project;
  void choose(project.tooWide === "drive" ? "This is a whole drive" : "This is your home folder", [
    h("p", null, h("code", { class: "path" }, label(root))),
    h("p", null, wideText(project)),
    h("p", null, h("strong", null, "Open the folder of one project instead."), " The agent then reads and changes files only there, search is faster, and trust covers what you know."),
  ], [
    { value: "restricted", label: trusted ? "Stop trusting it" : "Stay restricted" },
    { value: "trust", label: trusted ? "Keep trusting all of it" : "Trust all of it", style: "danger" },
    { value: "other", label: "Choose a project folder", style: "primary" },
  ]).then((answer) => {
    if (answer === "other") return openFolderDialog();
    if (answer === "trust") {
      save(answeredKey(root), null);
      if (!trusted) void setTrust(true);
    } else if (!trusted) {
      save(answeredKey(root), true);
    } else if (answer === "restricted") {
      save(answeredKey(root), true);
      void setTrust(false);
    }
  });
}

export function openTrustPrompt(): void {
  const { project } = store.state;
  if (!project) return;
  if (project.tooWide) return wideFolderPrompt(project);
  void choose("Do you trust the files in this folder?", [
    h("p", null, h("code", { class: "path" }, label(project.root))),
    h("p", null, "Code can run programs on your computer through build scripts, Git settings and agent commands. If you did not write it, or do not know who did, look around in restricted mode first."),
    h("dl", { class: "trust-list" },
      h("dt", null, "Restricted mode"),
      h("dd", null, "You can read and edit files, and the agent can suggest edits you approve one by one. Commands, the terminal, Git, auto-edit, MCP servers and language support are off."),
      h("dt", null, "Trusted"),
      h("dd", null, "Everything works. The agent still asks before each command unless you allow it by rule.")),
  ], [
    { value: "restricted", label: "Stay restricted" },
    { value: "trust", label: "Trust this folder", style: "primary" },
  ]).then((answer) => {
    if (answer === "trust") {
      save(answeredKey(project.root), null);
      void setTrust(true);
    } else {
      save(answeredKey(project.root), true);
    }
  });
}

/** Asks once per folder; the status bar offers it again. */
export function askTrustWhenNeeded(): void {
  store.watch((s) => [s.project?.root], () => {
    const { project } = store.state;
    if (project && !project.trusted && !load(answeredKey(project.root), false)) openTrustPrompt();
  });
}
