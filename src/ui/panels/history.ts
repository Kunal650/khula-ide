/** The commits of the branch, or of one file, and what each changed. */
import type { GitCommit, GitCommitDetail } from "../../shared/protocol.ts";
import { debounce, fill, h } from "../lib/dom.ts";
import { errorText, rpc } from "../lib/rpc.ts";
import { label } from "../lib/visible.ts";
import { projectSwitched, store } from "../state.ts";
import { isViewShown, openDiff, openView } from "./editor.ts";

const VIEW_ID = "view:history";
const STATES: Record<string, string> = { A: "added", D: "deleted", M: "modified", T: "type changed" };

/** Only commits that changed this file. */
let only: string | null = null;
let commits: GitCommit[] = [];
let more = false;
/** Bumped to drop answers that came too late. */
let turn = 0;
const open = new Set<string>();
/** A commit never changes, so what it did is asked for once. */
const details = new Map<string, Promise<GitCommitDetail>>();

const what = h("p", null);
const all = h("button", { type: "button", class: "button", onclick: () => openHistory() }, "Show all commits");
const list = h("ol", { class: "log" });
const note = h("p", { class: "panel-note", role: "status" });
const older = h("button", { type: "button", class: "button", onclick: () => void load(true) }, "Show older commits");
const view = h("section", { class: "activity", "aria-label": "Git history", tabindex: "-1" },
  h("header", null, h("div", null, h("h2", null, "History"), what), all), note, list, h("div", { class: "row history-more" }, older));

async function load(further = false): Promise<void> {
  const mine = ++turn;
  older.disabled = true;
  try {
    const from = further ? commits.length : 0;
    const got = await rpc.call("git.log", { ...(only && { path: only }), ...(from && { skip: from }) });
    if (mine !== turn) return;
    // A commit made meanwhile shifts the pages, so that some come twice.
    const known = new Set(further ? commits.map((commit) => commit.id) : []);
    commits = further ? [...commits, ...got.commits.filter((commit) => !known.has(commit.id))] : got.commits;
    more = got.more;
    render();
  } catch (error) {
    if (mine === turn) { note.textContent = errorText(error); fill(list); older.hidden = true; }
  } finally {
    older.disabled = false;
  }
}

function detailOf(commit: GitCommit): Promise<GitCommitDetail> {
  let detail = details.get(commit.id);
  if (!detail) {
    detail = rpc.call("git.show", { id: commit.id });
    details.set(commit.id, detail);
    detail.catch(() => details.delete(commit.id));
  }
  return detail;
}

async function draw(commit: GitCommit, into: HTMLElement): Promise<void> {
  if (into.firstChild) return;
  fill(into, h("p", null, "Reading the commit\u2026"));
  try {
    const { message, files, others } = await detailOf(commit);
    const body = message.split("\n").slice(1).join("\n").trim();
    fill(into, body ? h("pre", { class: "commit-body", tabindex: "0" }, label(body)) : null,
      h("p", { class: "commit-id" }, "Commit ", h("code", null, commit.id.slice(0, 10)), " by ", label(commit.author)),
      h("ul", { class: "commit-files" }, files.map(({ path, state }) => {
        const word = STATES[state[0] ?? ""] ?? "changed";
        return h("li", null, h("button", {
          type: "button", class: "git-file", "aria-label": `${path}, ${word}. Show changes`,
          onclick: () => void openDiff({
            key: `commit:${commit.id}:${path}`, path, title: `${path.slice(path.lastIndexOf("/") + 1)} (${commit.id.slice(0, 7)})`,
            note: "before this commit, against after it", source: () => rpc.call("git.commitDiff", { id: commit.id, path }),
          }),
        }, h("span", { "aria-hidden": "true", class: `git-state git-${word.split(" ")[0]}`, title: word, "data-letter": word[0]!.toUpperCase() }), h("span", null, label(path))));
      })),
      others ? h("p", null, `${files.length ? "It also changed" : "It changed"} ${others} ${others === 1 ? "file" : "files"} not shown here.`)
        : files.length ? null : h("p", null, "It changed no files."));
  } catch (error) {
    fill(into);
    note.textContent = errorText(error);
  }
}

function render(): void {
  const branch = store.state.git?.branch;
  fill(what, only ? ["Commits that changed ", h("code", null, label(only))] : ["Commits of ", branch ? h("code", null, label(branch)) : "the checked out commit", ", the newest first."]);
  all.hidden = !only;
  older.hidden = !more;
  note.textContent = commits.length === 1 ? "1 commit." : commits.length ? `${more ? "The newest" : "All"} ${commits.length} commits.`
    : only ? "No commit has changed this file yet." : "There are no commits yet.";
  fill(list, commits.map((commit) => {
    const detail = h("div", { class: "log-detail" });
    const at = new Date(commit.at);
    const row = h("details", { class: "log-entry", open: open.has(commit.id) },
      h("summary", null, h("time", { datetime: commit.at, title: at.toLocaleString() }, at.toLocaleDateString()),
        h("span", { class: "log-summary" }, label(commit.subject || "No message"), commit.refs.map((ref) => h("span", { class: "ref" }, label(ref)))),
        h("span", { class: "log-kind" }, label(commit.author))),
      detail);
    row.addEventListener("toggle", () => { if (row.open) { open.add(commit.id); void draw(commit, detail); } else open.delete(commit.id); });
    if (row.open) void draw(commit, detail);
    return h("li", null, row);
  }));
}

export function openHistory(path: string | null = null): void {
  only = path;
  commits = [];
  more = false;
  fill(list);
  older.hidden = true;
  note.textContent = "Reading the history\u2026";
  openView({ id: VIEW_ID, title: "History", icon: "history", element: view, shown: () => void load() });
}

export function followHistory(): void {
  const soon = debounce(400, () => { if (isViewShown(VIEW_ID)) void load(); });
  // A commit, a pull or a switch changes one of these.
  store.watch((s) => [s.git?.branch, s.git?.upstream?.ahead, s.git?.upstream?.behind, s.git?.files.length], soon);
  projectSwitched.on(() => { turn++; only = null; commits = []; details.clear(); open.clear(); });
}
