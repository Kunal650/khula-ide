/** Asks whether an unfamiliar folder may run things, in plain words. */
import { setTrust } from "../app.ts";
import { h } from "../lib/dom.ts";
import { load, save } from "../lib/storage.ts";
import { label } from "../lib/visible.ts";
import { choose } from "../parts/dialog.ts";
import { store } from "../state.ts";

const answeredKey = (root: string): string => `restricted:${root}`;

export function openTrustPrompt(): void {
  const { project } = store.state;
  if (!project) return;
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
