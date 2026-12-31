/** Git: what is staged, what is not, committing it, branches, and the remote. */
import { isConflict } from "../../shared/git.ts";
import type { GitFile, GitOperation, GitStatus } from "../../shared/protocol.ts";
import { refreshGit, setGit } from "../app.ts";
import { fill, h, rovingKeys } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { errorCode, rpc } from "../lib/rpc.ts";
import { label } from "../lib/visible.ts";
import { choose, confirmDanger } from "../parts/dialog.ts";
import { openPicker } from "../parts/picker.ts";
import type { PickerItem } from "../parts/picker.ts";
import { attempt, toast, toastError } from "../parts/toast.ts";
import { projectSwitched, store } from "../state.ts";
import { openDiff, openFile } from "./editor.ts";
import { openHistory } from "./history.ts";
import { openTrustPrompt } from "./trust.ts";

const STATES: Record<string, [letter: string, word: string]> = {
  M: ["M", "modified"], A: ["A", "added"], D: ["D", "deleted"], R: ["R", "renamed"],
  C: ["C", "copied"], T: ["T", "type changed"], "?": ["N", "new"],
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
  let merged = false;
  let status: GitStatus | undefined;
  try {
    status = await rpc.call(method, {}).catch(async (error: unknown) => {
      if (method !== "git.pull" || errorCode(error) !== "conflict" || !(await mayMerge(git?.upstream?.name))) throw error;
      merged = true;
      return rpc.call("git.pull", { merge: true });
    });
  } catch (error) {
    if (errorCode(error) !== "conflict") toastError(error); // Otherwise the person has just said no.
  }
  syncing = null;
  if (project?.root !== store.state.project?.root) return render();
  if (status) {
    const got = git?.upstream?.behind || status.upstream?.name !== git?.upstream?.name;
    if (status.operation) toast("Git could not merge everything by itself. The files in conflict are listed first.");
    else toast(merged ? "Merged the new commits with yours." : method === "git.push" ? `Pushed to ${status.upstream?.name ?? "the remote"}.` : got ? "Pulled the new commits." : "Up to date with the remote.");
    setGit(status);
  } else {
    void refreshGit(); // A fetch may have worked before the rest failed.
  }
  render();
}

const mayMerge = async (name = "the remote"): Promise<boolean> => (await choose("Merge the new commits with yours?", [
  h("p", null, "You and ", h("code", null, label(name)), " both have new commits. Merging makes one more commit that joins them."),
  h("p", null, "Where both changed the same lines, you decide which to keep. Until it is finished you can go back to how it is now."),
], [{ value: "no", label: "Not now" }, { value: "merge", label: "Merge", style: "primary" }])) === "merge";

const NAMES: Record<GitOperation, string> = { merge: "merge", rebase: "rebase", "cherry-pick": "cherry-pick", revert: "revert" };

async function finish(): Promise<void> {
  const status = await attempt(() => rpc.call("git.continue", {}));
  if (!status) return void refreshGit();
  setGit(status);
  toast(status.operation ? "The next commit is in conflict too." : "Finished.");
}

async function giveUp(operation: GitOperation): Promise<void> {
  const sure = await confirmDanger(`Stop this ${NAMES[operation]}?`, [
    h("p", null, "Everything goes back to how it was before it began. What you have settled so far is lost."),
  ], `Stop the ${NAMES[operation]}`);
  const status = sure ? await attempt(() => rpc.call("git.abort", {})) : undefined;
  if (status) setGit(status);
}

async function take(path: string, side: "current" | "incoming"): Promise<void> {
  const sure = await confirmDanger(`Use the ${side} version of the whole file?`, [
    h("p", null, h("code", { class: "path" }, label(path))),
    h("p", null, side === "current"
      ? "The file becomes what it was on the side that is checked out. Nothing of the other side is used, and edits made since are lost."
      : "The file becomes what it is on the side that comes in. Nothing of your side is used, and edits made since are lost."),
  ], `Use ${side}`);
  const status = sure ? await attempt(() => rpc.call("git.take", { path, side })) : undefined;
  if (status) setGit(status);
}

/** What was begun and not finished, with the files that hold it up. */
function operationPart(operation: GitOperation, conflicts: GitFile[]): HTMLElement {
  return h("section", { class: "git-section git-operation", "aria-label": `Unfinished ${NAMES[operation]}` },
    h("p", null, h("strong", null, `A ${NAMES[operation]} is under way. `), conflicts.length
      ? `${conflicts.length === 1 ? "1 file is" : `${conflicts.length} files are`} in conflict. Open each one and choose what to keep.`
      : "Nothing is in conflict any more."),
    conflicts.length ? h("ul", null, conflicts.map(({ path }) => {
      const cut = path.lastIndexOf("/") + 1;
      return h("li", { class: "git-row git-conflict" },
        h("button", { type: "button", class: "git-file", title: path, "aria-label": `${path.slice(cut)} ${path.slice(0, cut)}, in conflict. Open`, onclick: () => void openFile(path) },
          h("span", { "aria-hidden": "true", class: "git-state git-in", title: "in conflict", "data-letter": "!" }), h("span", { class: "git-name" }, label(path.slice(cut))), " ", h("small", null, label(path.slice(0, cut)))),
        h("button", { type: "button", class: "link", "aria-label": `Use the current version of ${path}`, title: "Use the current version of the whole file\u2026", onclick: () => void take(path, "current") }, "Current"),
        h("button", { type: "button", class: "link", "aria-label": `Use the incoming version of ${path}`, title: "Use the incoming version of the whole file\u2026", onclick: () => void take(path, "incoming") }, "Incoming"));
    })) : null,
    h("div", { class: "row" },
      h("button", { type: "button", class: "button button-small button-primary", disabled: conflicts.length > 0, onclick: () => void finish() }, `Finish the ${NAMES[operation]}`),
      h("button", { type: "button", class: "button button-small", onclick: () => void giveUp(operation) }, "Stop it\u2026")));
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
        h("button", { type: "button", class: "git-file", title: file.path, "aria-label": `${file.path.slice(cut)} ${file.path.slice(0, cut)}, ${word}. Show changes`, onclick: () => show(file, staged) },
          h("span", { "aria-hidden": "true", class: `git-state git-${word.split(" ")[0]}`, title: word, "data-letter": letter }),
          h("span", { class: "git-name" }, label(file.path.slice(cut))), " ", h("small", null, label(file.path.slice(0, cut)))),
        !staged && file.worktree !== " " ? h("button", {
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
  const conflicts = git.files.filter(isConflict);
  const settled = git.files.filter((f) => !isConflict(f));
  const staged = settled.filter((f) => f.index !== " " && f.index !== "?");
  const unstaged = settled.filter((f) => f.worktree !== " " || f.index === "?");
  const sameForm = form.isConnected;
  commitButton.disabled = !staged.length;
  commitButton.textContent = staged.length ? `Commit ${staged.length} ${staged.length === 1 ? "file" : "files"}` : "Nothing staged";
  const lists = [section("Staged", staged, true), section("Changes", unstaged, false)];
  // Git has the message for it already, and "Finish" uses that.
  form.hidden = git.operation !== null;
  const operation = git.operation || conflicts.length ? operationPart(git.operation ?? "merge", conflicts) : null;
  const list = h("div", { class: "git-lists" }, operation, git.operation ? null : remoteRow(git), operation || lists.some(Boolean) ? lists : h("p", { class: "empty" }, "No changes since the last commit."));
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
        type: "button", class: "icon-button", "aria-label": "Show the history", title: "Show the history", onclick: () => openHistory(),
      }, icon("history")), h("button", {
        type: "button", class: "icon-button", "aria-label": "Refresh Git status", title: "Refresh Git status", onclick: () => void refreshGit(),
      }, icon("refresh")))),
    content);
}
