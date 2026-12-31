/** Git: what is staged, what is not, committing it, branches, and the remote. */
import type { GitFile, GitStatus } from "../../shared/protocol.ts";
import { refreshGit, setGit } from "../app.ts";
import { fill, h, rovingKeys } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { rpc } from "../lib/rpc.ts";
import { label } from "../lib/visible.ts";
import { confirmDanger } from "../parts/dialog.ts";
import { openPicker } from "../parts/picker.ts";
import type { PickerItem } from "../parts/picker.ts";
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

async function discard(file: GitFile): Promise<void> {
  const isNew = file.worktree === "?";
  const sure = await confirmDanger(isNew ? "Delete this new file?" : "Discard the changes in this file?", [
    h("p", null, h("code", { class: "path" }, label(file.path))),
    h("p", null, isNew
      ? "Git has no copy of it, so it cannot be brought back."
      : `The file goes back to ${file.index === " " ? "the last commit" : "what is staged"}. The changes made since then are lost for good.`),
  ], isNew ? "Delete the file" : "Discard the changes");
  if (!sure) return;
  const status = await attempt(() => rpc.call("git.discard", { paths: [file.path] }));
  if (status) setGit(status);
  else void refreshGit();
}

/** Which of the two is under way. Both can take a while. */
let syncing: "git.push" | "git.pull" | null = null;

export async function sync(method: "git.push" | "git.pull"): Promise<void> {
  if (syncing) return;
  syncing = method;
  render();
  const { project, git } = store.state;
  const status = await attempt(() => rpc.call(method, {}));
  syncing = null;
  if (project?.root !== store.state.project?.root) return render();
  if (status) {
    const got = git?.upstream?.behind || status.upstream?.name !== git?.upstream?.name;
    toast(method === "git.push" ? `Pushed to ${status.upstream?.name ?? "the remote"}.` : got ? "Pulled the new commits." : "Up to date with the remote.");
    setGit(status);
  } else {
    void refreshGit(); // A fetch may have worked before the rest failed.
  }
  render();
}

async function switchTo(name: string, create: boolean): Promise<void> {
  const status = await attempt(() => rpc.call("git.switch", { name, create }));
  if (!status) return;
  setGit(status);
  toast(create ? `Created the branch ${name}.` : `Switched to ${name}.`);
}

/** Lists the branches; a name that is not among them can be created. */
export function openBranches(): void {
  const current = store.state.git?.branch;
  let all: Promise<string[]> | undefined;
  openPicker({
    label: "Branches", placeholder: "Find a branch, or type a name for a new one", empty: "No branch yet. Type a name to create one.",
    find: async (query) => {
      const names = await (all ??= rpc.call("git.branches", {}));
      const wanted = query.trim();
      const found: PickerItem[] = names.filter((name) => name.toLowerCase().includes(wanted.toLowerCase())).slice(0, 100).map((name) => ({
        content: [h("span", null, label(name)), name === current ? h("small", null, "current") : null],
        run: () => { if (name !== current) void switchTo(name, false); },
      }));
      if (wanted && !names.includes(wanted)) {
        const name = wanted.replace(/\s+/g, "-");
        found.push({ content: [h("span", null, "Create the branch ", h("strong", null, label(name)))], run: () => void switchTo(name, true) });
      }
      return found;
    },
  });
}

function remoteRow(git: GitStatus): HTMLElement | null {
  if (!git.branch) return null;
  const follows = git.upstream && !git.upstream.gone ? git.upstream : null;
  const action = (method: "git.push" | "git.pull", text: string, count: number, title: string): HTMLElement => h("button", {
    type: "button", class: "button button-small", title, disabled: syncing !== null, onclick: () => void sync(method),
  }, icon(method === "git.push" ? "push" : "pull", 14), syncing === method ? `${text}ing\u2026` : text, count ? h("span", { class: "count" }, count) : null);
  return h("div", { class: "git-remote" },
    follows ? action("git.pull", "Pull", follows.behind, `Get the new commits of ${follows.name}`) : null,
    action("git.push", "Push", follows?.ahead ?? 0, follows ? `Send your commits to ${follows.name}` : "Put this branch on the remote"));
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
        !staged && file.worktree !== " " && word !== "in conflict" ? h("button", {
          type: "button", class: "icon-button", "aria-label": `Discard changes in ${file.path}`, title: "Discard changes\u2026", onclick: () => void discard(file),
        }, icon("undo", 14)) : null,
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
    return fill(content, h("div", { class: "empty" }, h("p", null, "This folder is not a Git repository."),
      h("button", { type: "button", class: "button", onclick: () => void attempt(() => rpc.call("git.init", {})).then((status) => status && setGit(status)) }, "Start a repository")));
  }
  const staged = git.files.filter((f) => f.index !== " " && f.index !== "?" && f.index !== "U");
  const unstaged = git.files.filter((f) => f.worktree !== " " || f.index === "?" || f.index === "U");
  const sameForm = form.isConnected;
  commitButton.disabled = !staged.length;
  commitButton.textContent = staged.length ? `Commit ${staged.length} ${staged.length === 1 ? "file" : "files"}` : "Nothing staged";
  const lists = [section("Staged", staged, true), section("Changes", unstaged, false)];
  const list = h("div", { class: "git-lists" }, remoteRow(git), lists.some(Boolean) ? lists : h("p", { class: "empty" }, "No changes since the last commit."));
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
  const branch = h("button", { type: "button", class: "branch", title: "Switch or create a branch", onclick: openBranches });
  store.watch((s) => [s.git, s.gitError, s.project?.trusted], () => {
    const { git } = store.state;
    const name = git?.branch ?? "no branch";
    branch.hidden = !git?.isRepo;
    branch.setAttribute("aria-label", `Branch ${name}. Switch or create`);
    fill(branch, icon("branch", 13), h("span", null, label(name)));
    render();
  });
  return h("div", { class: "panel" },
    h("header", { class: "panel-head" }, h("h2", { class: "panel-title" }, "Git"), branch,
      h("div", { class: "tools" }, h("button", {
        type: "button", class: "icon-button", "aria-label": "Refresh Git status", title: "Refresh Git status", onclick: () => void refreshGit(),
      }, icon("refresh")))),
    content);
}
