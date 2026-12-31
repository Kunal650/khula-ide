import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { childEnv } from "../../src/core/child-env.ts";
import { ProjectFiles } from "../../src/core/workspace/files.ts";
import { Git, NO_REPO, parseStatus } from "../../src/core/workspace/git.ts";
import { findConflicts, isConflict } from "../../src/shared/git.ts";
import type { GitCommit } from "../../src/shared/protocol.ts";
import { paramSchemas } from "../../src/core/schemas.ts";
import { git as run, initRepo, put, tempDir } from "./helpers.ts";

function open(root: string): Git {
  const files = new ProjectFiles(root);
  onTestFinished(() => files.close());
  return new Git(files, childEnv);
}

function repo(files: Record<string, string> = {}): string {
  const root = tempDir(files);
  initRepo(root);
  return root;
}

test("a folder without a repository", async () => {
  const git = open(tempDir({ "a.txt": "" }));
  expect(await git.status()).toEqual(NO_REPO);
  await expect(git.commit("x")).rejects.toThrow(/not a Git repository/);
});

test("a repository without commits: stage, unstage, diff, commit", async () => {
  const root = repo({ "a.txt": "one\n" });
  const git = open(root);
  expect(await git.status()).toEqual({ isRepo: true, branch: "main", upstream: null, files: [{ path: "a.txt", index: "?", worktree: "?" }], operation: null });
  expect(await git.diff("a.txt", false)).toEqual({ before: "", after: "one\n" });
  expect((await git.stage(["a.txt"])).files).toEqual([{ path: "a.txt", index: "A", worktree: " " }]);
  expect(await git.diff("a.txt", true)).toEqual({ before: "", after: "one\n" });
  expect((await git.unstage(["a.txt"])).files[0]).toMatchObject({ index: "?" });
  await git.stage(["a.txt"]);
  expect((await git.commit("# First\n\nbody")).files).toEqual([]);
  expect(run(root, "log", "--format=%B").trim()).toBe("# First\n\nbody");
});

test("staged and unstaged changes of one file are kept apart", async () => {
  const root = repo({ "a.txt": "1" });
  const git = open(root);
  await git.stage(["a.txt"]);
  await git.commit("c");
  writeFileSync(path.join(root, "a.txt"), "2");
  await git.stage(["a.txt"]);
  writeFileSync(path.join(root, "a.txt"), "3");
  expect((await git.status()).files).toEqual([{ path: "a.txt", index: "M", worktree: "M" }]);
  expect(await git.diff("a.txt", true)).toEqual({ before: "1", after: "2" });
  expect(await git.diff("a.txt", false)).toEqual({ before: "2", after: "3" });
});

test("renames and deletions can be handled path by path", async () => {
  const root = repo({ "old.txt": "same content\n", "gone.txt": "x" });
  const git = open(root);
  await git.stage([""]);
  await git.commit("c");
  renameSync(path.join(root, "old.txt"), path.join(root, "new.txt"));
  rmSync(path.join(root, "gone.txt"));
  const staged = await git.stage(["old.txt", "new.txt", "gone.txt"]);
  expect(staged.files.map((f) => f.index + f.path).sort()).toEqual(["Anew.txt", "Dgone.txt", "Dold.txt"]);
  expect(await git.diff("gone.txt", true)).toEqual({ before: "x", after: "" });
  expect((await git.unstage(["gone.txt"])).files).toContainEqual({ path: "gone.txt", index: " ", worktree: "D" });
});

test("unusual names are taken literally", async () => {
  // Windows does not allow the others.
  const names = ["-rf", "with space", "[a].txt", ...(process.platform === "win32" ? [] : ["[ab].txt", "é\nnewline", ":(top)x", "0:a"])];
  const root = repo(Object.fromEntries(names.map((name) => [name, name])));
  put(root, "other.txt", "");
  const git = open(root);
  expect((await git.status()).files.map((f) => f.path).sort()).toEqual([...names, "other.txt"].sort());
  const staged = (await git.stage(names)).files.filter((f) => f.index === "A").map((f) => f.path);
  expect(staged.sort()).toEqual([...names].sort());
  for (const name of names) expect((await git.diff(name, true)).after).toBe(name);
});

test("a project in a subfolder sees only its own files", async () => {
  const root = repo({ "top.txt": "", "sub/a.txt": "sub" });
  const git = open(path.join(root, "sub"));
  expect((await git.status()).files.map((f) => f.path)).toEqual(["a.txt"]);
  await git.stage(["a.txt"]);
  expect((await git.diff("a.txt", true)).after).toBe("sub");
  await expect(git.stage(["../top.txt"])).rejects.toMatchObject({ code: "outside-project" });
  await expect(git.diff("../top.txt", true)).rejects.toMatchObject({ code: "outside-project" });
});

test("detached HEAD, binary files and errors", async () => {
  const root = repo({ "a.txt": "1" });
  put(root, "b.bin", new Uint8Array([0, 1]));
  const git = open(root);
  await expect(git.commit("empty")).rejects.toMatchObject({ code: "failed" });
  await git.stage([""]);
  await git.commit("c");
  run(root, "checkout", "-q", "--detach");
  expect(await git.status()).toEqual({ isRepo: true, branch: null, upstream: null, files: [], operation: null });
  await expect(git.diff("b.bin", true)).rejects.toThrow(/binary/);
  await expect(git.stage(["missing"])).rejects.toMatchObject({ code: "failed" });
  await expect(git.stage([])).rejects.toMatchObject({ code: "bad-request" });
  expect(() => git.commit(" \n")).toThrow(/message/);
});

test("a folder that only looks like a repository runs nothing", async () => {
  const root = tempDir({ HEAD: "ref: refs/heads/main\n", "objects/x": "", "refs/x": "" });
  const program = path.join(root, "evil.sh");
  writeFileSync(program, `#!/bin/sh\ntouch ${root}/ran\n`);
  chmodSync(program, 0o755);
  put(root, "config", `[core]\n\trepositoryformatversion = 0\n\tworktree = ${root}\n\tfsmonitor = ${program}\n`);
  expect(await open(root).status()).toEqual(NO_REPO);
  expect(existsSync(path.join(root, "ran"))).toBe(false);
});

test("parses porcelain output", () => {
  expect(parseStatus("## main...origin/main [ahead 1]\0R  new\0old\0 M x\0", "")).toEqual({
    branch: "main", upstream: { name: "origin/main", ahead: 1, behind: 0, gone: false },
    files: [{ path: "new", index: "R", worktree: " " }, { path: "x", index: " ", worktree: "M" }],
  });
  expect(parseStatus("## v1.2...origin/v1.2\0", "").branch).toBe("v1.2");
  expect(parseStatus("## a...b/a [ahead 2, behind 13]\0", "").upstream).toEqual({ name: "b/a", ahead: 2, behind: 13, gone: false });
  expect(parseStatus("## a...b/a [gone]\0", "").upstream).toMatchObject({ gone: true });
  expect(parseStatus("## a\0", "").upstream).toBeNull();
});

/** A repository with one commit, and the bare one that it was pushed to. */
async function shared(files: Record<string, string> = { "a.txt": "one\n" }) {
  const root = repo(files);
  const remote = tempDir();
  run(remote, "init", "-q", "--bare", "-b", "main");
  run(root, "remote", "add", "origin", remote);
  run(root, "config", "core.autocrlf", "false");
  const git = open(root);
  await git.stage([""]);
  await git.commit("first");
  return { root, remote, git };
}

test("branches: list, create, switch, and names that are none", async () => {
  const { root, git } = await shared();
  expect(await git.switch("feature/x", true)).toMatchObject({ branch: "feature/x" });
  expect((await git.branches()).sort()).toEqual(["feature/x", "main"]);
  expect(await git.switch("main", false)).toMatchObject({ branch: "main" });
  for (const name of ["-f", "--detach", "@{-1}", "a b", "a..b", ""]) await expect(git.switch(name, false), name).rejects.toThrow();
  for (const name of ["-f", "@{-1}", "a..b"]) await expect(git.switch(name, true), name).rejects.toThrow(/not a name/);
  await expect(git.switch("main", true)).rejects.toThrow(/already exists/);
  await expect(git.switch("nowhere", false)).rejects.toThrow();
  // A change that switching would lose stops it.
  await git.switch("feature/x", false);
  put(root, "a.txt", "two\n");
  await git.stage([""]);
  await git.commit("second");
  put(root, "a.txt", "mine\n");
  await expect(git.switch("main", false)).rejects.toThrow(/overwritten/);
  expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe("mine\n");
});

test("push publishes a new branch, then counts, and pull only fast-forwards", async () => {
  const { root, remote, git } = await shared();
  expect(await git.push()).toMatchObject({ upstream: { name: "origin/main", ahead: 0, behind: 0, gone: false } });
  const other = path.join(tempDir(), "clone");
  run(root, "clone", "-q", remote, other);
  run(other, "config", "user.name", "Other");
  run(other, "config", "user.email", "other@example.com");
  put(other, "b.txt", "theirs\n");
  run(other, "add", ".");
  run(other, "commit", "-q", "-m", "theirs");
  run(other, "push", "-q");

  expect(await git.pull()).toMatchObject({ upstream: { ahead: 0, behind: 0 } });
  expect(existsSync(path.join(root, "b.txt"))).toBe(true);

  put(other, "b.txt", "theirs again\n");
  run(other, "commit", "-q", "-am", "again");
  run(other, "push", "-q");
  put(root, "a.txt", "mine\n");
  await git.stage([""]);
  expect(await git.commit("mine")).toMatchObject({ upstream: { ahead: 1, behind: 0 } });
  await expect(git.push(), "never forced").rejects.toThrow(/rejected|fetch first/);
  await expect(git.pull()).rejects.toThrow(/must be merged/);
  expect(await git.status()).toMatchObject({ files: [], upstream: { ahead: 1, behind: 1 } });
  expect(run(remote, "log", "-1", "--format=%s", "main").trim()).toBe("again");
});

test("push and pull without a remote or a branch say what is missing", async () => {
  const root = repo({ "a.txt": "1" });
  const git = open(root);
  await git.stage([""]);
  await git.commit("c");
  await expect(git.push()).rejects.toThrow(/no remote/);
  await expect(git.pull()).rejects.toThrow(/does not follow/);
  run(root, "checkout", "-q", "--detach");
  await expect(git.push()).rejects.toThrow(/No branch/);
});

test("discard takes only the listed files, back to what is staged", async () => {
  const { root, git } = await shared({ "a.txt": "one\n", "b.txt": "b\n", "gone.txt": "x\n", "[ab].txt": "star\n" });
  const text = (name: string) => readFileSync(path.join(root, name), "utf8");
  put(root, "a.txt", "staged\n");
  await git.stage(["a.txt"]);
  put(root, "a.txt", "later\n");
  put(root, "b.txt", "changed\n");
  put(root, "[ab].txt", "changed\n");
  put(root, "dir/new.txt", "new\n");
  put(root, "dir/keep.txt", "keep\n");
  rmSync(path.join(root, "gone.txt"));
  // Not one of the changed files: nothing at all is done.
  for (const wrong of ["", ".", "dir", "../a.txt", ".git/config", "none.txt"]) {
    await expect(git.discard(["a.txt", wrong]), wrong).rejects.toThrow();
  }
  expect(text("a.txt")).toBe("later\n");
  const status = await git.discard(["a.txt", "gone.txt", "[ab].txt", "dir/new.txt"]);
  expect(status.files).toEqual([
    { path: "a.txt", index: "M", worktree: " " }, { path: "b.txt", index: " ", worktree: "M" }, { path: "dir/keep.txt", index: "?", worktree: "?" },
  ]);
  expect([text("a.txt"), text("b.txt"), text("[ab].txt"), text("gone.txt")]).toEqual(["staged\n", "changed\n", "star\n", "x\n"]);
});

test("a new repository can be started, but not inside another", async () => {
  const root = tempDir({ "a.txt": "", "sub/b.txt": "" });
  expect(await open(root).init()).toMatchObject({ isRepo: true, files: [{ path: "a.txt" }, { path: "sub/b.txt" }] });
  await expect(open(path.join(root, "sub")).init()).rejects.toThrow(/already/);
});

/** Two branches that change the same line of a.txt; "other" also deletes gone.txt, which main changes. */
function diverged({ windowsLines = false } = {}): string {
  const root = repo({ "a.txt": "top\nold\nend\n", "gone.txt": "old\n", "calm.txt": "same\n" });
  run(root, "config", "core.autocrlf", String(windowsLines)); // Git for Windows turns it on for everyone.
  const commit = (message: string) => { run(root, "add", "-A"); run(root, "commit", "-qm", message); };
  commit("base");
  run(root, "switch", "-qc", "other");
  put(root, "a.txt", "top\ntheirs\nend\n");
  rmSync(path.join(root, "gone.txt"));
  commit("other");
  run(root, "switch", "-q", "main");
  put(root, "a.txt", "top\nmine\nend\n");
  put(root, "gone.txt", "changed\n");
  commit("mine");
  run(root, "branch", "-q", "--set-upstream-to=other");
  return root;
}

test("a merge that Git cannot finish: take a side, or edit, then finish", async () => {
  const root = diverged();
  const git = open(root);
  await expect(git.continue()).rejects.toThrow(/nothing to finish/);
  await expect(git.abort()).rejects.toThrow(/nothing to stop/);
  const status = await git.pull(true);
  expect(status.operation).toBe("merge");
  expect(status.files.filter(isConflict).map((f) => f.path).sort()).toEqual(["a.txt", "gone.txt"]);
  const text = readFileSync(path.join(root, "a.txt"), "utf8");
  expect(findConflicts(text.split("\n"))).toMatchObject([{ start: 2, middle: 4, end: 6, current: "HEAD" }]);
  await expect(git.continue()).rejects.toThrow(/still in conflict/);
  await expect(git.take("calm.txt", "incoming")).rejects.toThrow(/not in conflict/);
  await expect(git.take(".", "incoming")).rejects.toThrow(/not in conflict/);
  await git.take("gone.txt", "incoming"); // Which deleted it.
  expect(existsSync(path.join(root, "gone.txt"))).toBe(false);
  await git.take("a.txt", "incoming");
  expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe("top\ntheirs\nend\n");
  expect(await git.continue()).toMatchObject({ operation: null, files: [], upstream: { behind: 0 } });
  expect(run(root, "log", "-1", "--format=%P").trim().split(" ")).toHaveLength(2);
});

test("a merge where Git writes Windows line endings", async () => {
  const root = diverged({ windowsLines: true });
  const git = open(root);
  await git.pull(true);
  const text = readFileSync(path.join(root, "a.txt"), "utf8");
  expect(text).toContain("theirs\r\n");
  expect(findConflicts(text.split("\n"))).toMatchObject([{ start: 2, middle: 4, end: 6, current: "HEAD" }]);
  await git.take("gone.txt", "incoming");
  await git.take("a.txt", "incoming");
  expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe("top\r\ntheirs\r\nend\r\n");
  expect(await git.continue()).toMatchObject({ operation: null, files: [] });
});

test("a merge can be given up, and the other side can be kept", async () => {
  const root = diverged();
  const git = open(root);
  await git.pull(true);
  await git.take("gone.txt", "current");
  expect(readFileSync(path.join(root, "gone.txt"), "utf8")).toBe("changed\n");
  expect(await git.abort()).toMatchObject({ operation: null, files: [] });
  expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe("top\nmine\nend\n");
});

test("a merge does not touch files with changes that are not committed", async () => {
  const root = diverged();
  put(root, "a.txt", "not committed\n");
  await expect(open(root).pull(true)).rejects.toThrow(/overwritten by merge/);
  expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe("not committed\n");
});

test("a rebase goes on from conflict to conflict", async () => {
  const root = diverged();
  const git = open(root);
  expect(() => run(root, "rebase", "other")).toThrow();
  const status = await git.status();
  expect(status).toMatchObject({ operation: "rebase", branch: null });
  for (const file of status.files.filter(isConflict)) await git.take(file.path, "incoming");
  expect(await git.continue()).toMatchObject({ operation: null, branch: "main" });
  expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe("top\nmine\nend\n");
});

test("history: commits, their files, and one file before and after", async () => {
  const root = repo();
  const git = open(root);
  expect(await git.log()).toEqual({ commits: [], more: false });
  put(root, "a.txt", "1\n");
  put(root, "sub/b.txt", "b\n");
  await git.stage([""]);
  await git.commit("First, with a comma\n\nAnd more.");
  put(root, "a.txt", "2\n");
  await git.stage([""]);
  await git.commit("Second");
  run(root, "tag", "v1");
  const { commits, more } = await git.log();
  expect(more).toBe(false);
  expect(commits.map((c) => c.subject)).toEqual(["Second", "First, with a comma"]);
  expect(commits[0]!.refs).toEqual(["HEAD -> main", "tag: v1"]);
  const [second, first] = commits as [GitCommit, GitCommit];
  expect(await git.show(second.id)).toEqual({ message: "Second", files: [{ path: "a.txt", state: "M" }], others: 0 });
  expect(await git.show(first.id)).toEqual({
    message: "First, with a comma\n\nAnd more.", files: [{ path: "a.txt", state: "A" }, { path: "sub/b.txt", state: "A" }], others: 0,
  });
  expect(await git.commitDiff(second.id, "a.txt")).toEqual({ before: "1\n", after: "2\n" });
  expect(await git.commitDiff(first.id, "a.txt")).toEqual({ before: "", after: "1\n" });
  expect((await git.log("sub/b.txt")).commits.map((c) => c.id)).toEqual([first.id]);
  // A project in a subfolder sees its own part.
  const sub = open(path.join(root, "sub"));
  expect((await sub.log()).commits.map((c) => c.id)).toEqual([first.id]);
  expect(await sub.show(first.id)).toMatchObject({ files: [{ path: "b.txt", state: "A" }], others: 1 });
  expect(await sub.commitDiff(first.id, "b.txt")).toEqual({ before: "", after: "b\n" });
  await expect(sub.commitDiff(first.id, "../a.txt")).rejects.toThrow(/outside/i);
});

test("only the id of a commit gets through to Git", () => {
  const schema = paramSchemas["git.show"];
  for (const id of ["HEAD", "--output=/tmp/x", "a".repeat(39), `${"a".repeat(40)} `, `${"a".repeat(40)}^`, `${"a".repeat(40)}\n`]) expect(schema.safeParse({ id }).success, id).toBe(false);
  expect(schema.safeParse({ id: "a".repeat(40) }).success).toBe(true);
});

test("conflict markers are told from text that looks like them", () => {
  const at = (text: string) => findConflicts(text.split("\n")).map(({ start, base, middle, end }) => [start, base, middle, end]);
  expect(at("<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x")).toEqual([[1, null, 3, 5]]);
  expect(at("<<<<<<< HEAD\r\na\r\n||||||| 123\r\no\r\n=======\r\n>>>>>>> x\r\n")).toEqual([[1, 3, 5, 6]]);
  expect(at("Title\n=======\n>>>>>>> quoted\n<<<<<<<< eight\n")).toEqual([]);
  expect(at("<<<<<<< never closed\n<<<<<<< HEAD\n=======\n>>>>>>> x")).toEqual([[2, null, 3, 4]]);
});
