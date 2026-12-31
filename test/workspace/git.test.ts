import { chmodSync, existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { childEnv } from "../../src/core/child-env.ts";
import { ProjectFiles } from "../../src/core/workspace/files.ts";
import { Git, NO_REPO, parseStatus } from "../../src/core/workspace/git.ts";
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
  expect(await git.status()).toEqual({ isRepo: true, branch: "main", files: [{ path: "a.txt", index: "?", worktree: "?" }] });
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
  const names = ["-rf", "with space", "[a].txt", ...(process.platform === "win32" ? [] : ["*.txt", "é\nnewline", ":(top)x", "0:a"])];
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
  expect(await git.status()).toEqual({ isRepo: true, branch: null, files: [] });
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
    branch: "main",
    files: [{ path: "new", index: "R", worktree: " " }, { path: "x", index: " ", worktree: "M" }],
  });
  expect(parseStatus("## v1.2...origin/v1.2\0", "").branch).toBe("v1.2");
});
