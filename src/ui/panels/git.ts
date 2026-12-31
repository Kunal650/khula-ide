/** Git: what is staged, what is not, and committing it. */
import type { GitFile } from "../../shared/protocol.ts";
import { refreshGit, setGit } from "../app.ts";
import { fill, h, rovingKeys } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { rpc } from "../lib/rpc.ts";
import { label } from "../lib/visible.ts";
import { attempt, toast } from "../parts/toast.ts";
import { projectSwitched, store } from "../state.ts";
import { openDiff } from "./editor.ts";
import { openTrustPrompt } from "./trust.ts";

const STATES: Record<string, [letter: string, word: string]> = {
  M: ["M", "modified"], A: ["A", "added"], D: ["D", "deleted"], R: ["R", "renamed"],
  C: ["C", "copied"], T: ["T", "type changed"], U: ["!", "in conflict"], "?": ["N", "new"],
};

const content = h("div", { class: "git-content" });
const message = h("textarea", {
  id: "commit-message", rows: 3, placeholder: "Describe the change", "aria-label": "Commit message",
});
const commitButton = h("button", { type: "submit", class: "button button-primary" }, "Commit");
const form = h("form", {
  class: "commit-form",
  onsubmit: (event) => { event.preventDefault(); void commit(); },
}, message, commitButton);

async function commit(): Promise<void> {
  const text = message.value.trim();
  if (!text) { message.focus(); return; }
  commitButton.disabled = true;
  const status = await attempt(() => rpc.call("git.commit", { message: text }));
  if (status) {
    message.value = "";
    setGit(status);
    toast("Committed.");
  }
  render();
}

async function move(action: "git.stage" | "git.unstage", paths: string[]): Promise<void> {
  const status = await attempt(() => rpc.call(action, { paths }));
  if (status) setGit(status);
}

function show(file: GitFile, staged: boolean): void {
  void openDiff({
    key: `${staged ? "staged" : "worktree"}:${file.path}`, path: file.path,
    title: `${file.path.slice(file.path.lastIndexOf("/") + 1)} (${staged ? "staged" : "changes"})`,
    note: staged ? "last commit, against what is staged" : "last commit or staged text, against the file now",
    source: () => rpc.call("git.diff", { path: file.path, staged }),
  });
}

function section(title: string, files: GitFile[], staged: boolean): HTMLElement | null {
  if (!files.length) return null;
  const verb = staged ? "Unstage" : "Stage";
  const method = staged ? "git.unstage" : "git.stage";
  return h("section", { class: "git-section", "aria-label": title },
    h("header", null, h("h3", null, title, h("span", { class: "count" }, files.length)),
      h("button", { type: "button", class: "link", onclick: () => void move(method, files.map((f) => f.path)) }, `${verb} all`)),
    h("ul", null, files.map((file) => {
      const [letter, word] = STATES[file.worktree === "?" || file.index === "?" ? "?" : staged ? file.index : file.worktree] ?? ["\u2022", "changed"];
      const cut = file.path.lastIndexOf("/") + 1;
      return h("li", { class: "git-row" },
        h("button", { type: "button", class: "git-file", title: file.path, "aria-label": `${file.path}, ${word}. Show changes`, onclick: () => show(file, staged) },
          h("span", { class: `git-state git-${word.split(" ")[0]}`, title: word }, letter),
          h("span", { class: "git-name" }, label(file.path.slice(cut))), h("small", null, label(file.path.slice(0, cut)))),
        h("button", { type: "button", class: "icon-button", "aria-label": `${verb} ${file.path}`, title: verb, onclick: () => void move(method, [file.path]) },
          icon(staged ? "minus" : "plus", 14)));
    })));
}

function render(): void {
  const { git, gitError, project } = store.state;
  const focused = content.contains(document.activeElement) ? document.activeElement?.getAttribute("aria-label") : null;
  if (project && !project.trusted) {
    return fill(content, h("div", { class: "empty" },
      h("p", null, "Git is off in restricted mode. A repository can carry settings that run programs on your computer."),
      h("button", { type: "button", class: "button", onclick: openTrustPrompt }, "Review trust\u2026")));
  }
  if (gitError) return fill(content, h("p", { class: "empty" }, gitError));
  if (!git) return fill(content, h("p", { class: "empty" }, "Reading the repository\u2026"));
  if (!git.isRepo) {
    return fill(content, h("p", { class: "empty" }, "This folder is not a Git repository. To start one, run ", h("code", null, "git init"), " in the terminal."));
  }
  const staged = git.files.filter((f) => f.index !== " " && f.index !== "?" && f.index !== "U");
  const unstaged = git.files.filter((f) => f.worktree !== " " || f.index === "?" || f.index === "U");
  const sameForm = form.isConnected;
  commitButton.disabled = !staged.length;
  commitButton.textContent = staged.length ? `Commit ${staged.length} ${staged.length === 1 ? "file" : "files"}` : "Nothing staged";
  const lists = [section("Staged", staged, true), section("Changes", unstaged, false)];
  const list = h("div", { class: "git-lists" }, lists.some(Boolean) ? lists : h("p", { class: "empty" }, "No changes since the last commit."));
  rovingKeys(list, ".git-file", "vertical");
  // The form stays in place, so a refresh never interrupts typing.
  if (sameForm) content.lastElementChild?.replaceWith(list);
  else fill(content, form, list);
  if (focused) list.querySelector<HTMLElement>(`[aria-label="${CSS.escape(focused)}"]`)?.focus();
}

export function gitPanel(): HTMLElement {
  message.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void commit(); }
  });
  projectSwitched.on(() => { message.value = ""; });
  const branch = h("span", { class: "branch" });
  store.watch((s) => [s.git, s.gitError, s.project?.trusted], () => {
    const name = store.state.git?.branch;
    fill(branch, name ? [icon("branch", 13), label(name)] : null);
    render();
  });
  return h("div", { class: "panel" },
    h("header", { class: "panel-head" }, h("h2", { class: "panel-title" }, "Git"), branch,
      h("div", { class: "tools" }, h("button", {
        type: "button", class: "icon-button", "aria-label": "Refresh Git status", title: "Refresh Git status", onclick: () => void refreshGit(),
      }, icon("refresh")))),
    content);
}
