import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { isConflict } from "../../shared/git.ts";
import { CoreError, type GitCommit, type GitCommitDetail, type GitFile, type GitOperation, type GitStatus } from "../../shared/protocol.ts";
import { madeInSandbox } from "../sandbox/new-git.ts";
import { errnoOf } from "./errors.ts";
import { decodeText, type ProjectFiles } from "./files.ts";

const TIMEOUT_MS = 60_000;
/** For talking to a server, where a sign-in window may be waiting too. */
const REMOTE_TIMEOUT_MS = 300_000;
const MAX_BRANCHES = 1_000;
const LOG_PAGE = 50;
const MAX_COMMIT_FILES = 1_000;
const MAX_OUTPUT = 64 * 1024 * 1024;
/** Set when Khula itself was started from a Git hook; they would redirect every call. */
const REPO_VARIABLES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR", "GIT_NAMESPACE"];

export const NO_REPO: GitStatus = { isRepo: false, branch: null, upstream: null, files: [], operation: null };

interface Result {
  code: number;
  stdout: Buffer;
  stderr: string;
}

interface RunOptions {
  timeout?: number;
  env?: NodeJS.ProcessEnv;
}

/** Git for one project. Only call it for a trusted one: Git runs programs that the repository names. */
export class Git {
  readonly #files: ProjectFiles;
  readonly #childEnv: () => NodeJS.ProcessEnv;
  readonly #sandboxed: () => boolean;
  /** One at a time, as Git fails when its index is locked. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(files: ProjectFiles, childEnv: () => NodeJS.ProcessEnv, sandboxed = () => false) {
    this.#sandboxed = sandboxed;
    this.#files = files;
    this.#childEnv = childEnv;
  }

  status(): Promise<GitStatus> {
    return this.#inTurn(() => this.#status());
  }

  diff(input: string, staged: boolean): Promise<{ before: string; after: string }> {
    return this.#inTurn(async () => {
      const { relative } = await this.#files.guard.resolveEntry(input);
      const prefix = await this.#prefix();
      if (prefix === null) throw notRepo();
      const full = prefix + relative;
      if (staged) return { before: await this.#blob(`HEAD:${full}`, relative) ?? "", after: await this.#blob(`:0:${full}`, relative) ?? "" };
      // In a merge conflict there is no stage 0, and stage 2 is our side.
      const before = await this.#blob(`:0:${full}`, relative) ?? await this.#blob(`:2:${full}`, relative) ?? "";
      const after = await this.#files.read(relative).then((file) => file.content, (error: unknown) => {
        if (error instanceof CoreError && error.code === "not-found") return "";
        throw error;
      });
      return { before, after };
    });
  }

  stage(paths: string[]): Promise<GitStatus> {
    return this.#onPaths(["add", "--all"], paths);
  }

  unstage(paths: string[]): Promise<GitStatus> {
    // Unlike "restore --staged", this also works before the first commit.
    return this.#onPaths(["reset", "--quiet"], paths);
  }

  commit(message: string): Promise<GitStatus> {
    if (message.trim() === "") throw new CoreError("bad-request", "A commit message is needed.");
    return this.#inTurn(async () => {
      if (await this.#prefix() === null) throw notRepo();
      await this.#must(["commit", "--quiet", "--file=-"], message);
      return this.#status();
    });
  }

  init(): Promise<GitStatus> {
    return this.#inTurn(async () => {
      if (await this.#prefix() !== null) throw new CoreError("bad-request", "This folder is part of a Git repository already.");
      await this.#must(["init", "--quiet"]);
      return this.#status();
    });
  }

  branches(): Promise<string[]> {
    return this.#inTurn(async () => {
      if (await this.#prefix() === null) throw notRepo();
      const { stdout } = await this.#must([
        "for-each-ref", "--sort=-committerdate", `--count=${MAX_BRANCHES}`, "--format=%(refname:lstrip=2)", "refs/heads",
      ]);
      return stdout.toString("utf8").split("\n").filter(Boolean);
    });
  }

  switch(name: string, create: boolean): Promise<GitStatus> {
    return this.#inTurn(async () => {
      if (await this.#prefix() === null) throw notRepo();
      // "@{-1}" is a name for Git too, and "-f" an option.
      const valid = !name.startsWith("-") && (await this.#run(["check-ref-format", `refs/heads/${name}`])).code === 0;
      if (!valid) throw new CoreError("bad-request", "This is not a name that a branch can have.");
      await this.#must(["switch", "--quiet", "--no-guess", ...(create ? ["--create"] : []), name]);
      return this.#status();
    });
  }

  async push(): Promise<GitStatus> {
    const { branch, upstream } = await this.#onBranch();
    let args = ["push", "--quiet"];
    if (!upstream || upstream.gone) {
      const remotes = (await this.#must(["remote"])).stdout.toString("utf8").split("\n").filter(Boolean);
      const remote = remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0]! : null;
      if (remote === null || remote.startsWith("-")) {
        throw new CoreError("bad-request", remotes.length === 0
          ? "This repository has no remote to push to. Add one in the terminal: git remote add origin <address>"
          : "This repository has several remotes, and none is called origin. Push once in the terminal to choose one.");
      }
      args = [...args, "--set-upstream", remote, `refs/heads/${branch}`];
    }
    await this.#remote(args);
    return this.status();
  }

  async pull(merge = false): Promise<GitStatus> {
    const { upstream } = await this.#onBranch();
    if (!upstream || upstream.gone) throw new CoreError("bad-request", "This branch does not follow a branch on a remote, so there is nothing to pull.");
    await this.#remote(["fetch", "--quiet"]);
    return this.#inTurn(async () => {
      const now = await this.#status();
      if (now.upstream && now.upstream.ahead > 0 && now.upstream.behind > 0) {
        if (!merge) throw new CoreError("conflict", `You and ${now.upstream.name} both have new commits, so they must be merged.`);
        return this.#stepOf(["merge", "--quiet", "--no-edit", "@{upstream}"]);
      }
      if (now.upstream && now.upstream.behind > 0) await this.#must(["merge", "--quiet", "--ff-only", "@{upstream}"]);
      return this.#status();
    });
  }

  log(input?: string, skip = 0): Promise<{ commits: GitCommit[]; more: boolean }> {
    return this.#inTurn(async () => {
      if (await this.#prefix() === null) throw notRepo();
      const only = input ? (await this.#files.guard.resolveEntry(input)).relative : "";
      if ((await this.#run(["rev-parse", "--verify", "--quiet", "HEAD"])).code !== 0) return { commits: [], more: false }; // No commit yet.
      const { stdout } = await this.#must([
        "log", "-z", "--no-show-signature", "--decorate=short", `--max-count=${LOG_PAGE + 1}`, `--skip=${skip}`,
        "--format=%H%x00%an%x00%aI%x00%D%x00%s", "HEAD", "--", only || ".",
      ]);
      const fields = stdout.toString("utf8").split("\0");
      const commits: GitCommit[] = [];
      for (let i = 0; i + 4 < fields.length; i += 5) {
        const [id, author, at, refs, subject] = fields.slice(i, i + 5) as [string, string, string, string, string];
        commits.push({ id, author, at, subject, refs: refs.split(", ").filter(Boolean) });
      }
      return { commits: commits.slice(0, LOG_PAGE), more: commits.length > LOG_PAGE };
    });
  }

  show(id: string): Promise<GitCommitDetail> {
    return this.#inTurn(async () => {
      const prefix = await this.#prefix();
      if (prefix === null) throw notRepo();
      const message = (await this.#must(["log", "--no-show-signature", "--max-count=1", "--format=%B", id, "--"])).stdout.toString("utf8").trim();
      const parent = (await this.#run(["rev-parse", "--verify", "--quiet", `${id}^1`])).stdout.toString("utf8").trim();
      const { stdout } = await this.#must([
        "diff-tree", "-r", "-z", "--name-status", "--no-renames", "--no-commit-id", ...(parent ? [parent, id] : ["--root", id]), "--",
      ]);
      const fields = stdout.toString("utf8").split("\0");
      const files: GitCommitDetail["files"] = [];
      let others = 0;
      for (let i = 0; i + 1 < fields.length; i += 2) {
        const file = fields[i + 1]!;
        if (file.startsWith(prefix) && files.length < MAX_COMMIT_FILES) files.push({ path: file.slice(prefix.length), state: fields[i]! });
        else others++;
      }
      return { message, files, others };
    });
  }

  commitDiff(id: string, input: string): Promise<{ before: string; after: string }> {
    return this.#inTurn(async () => {
      const { relative } = await this.#files.guard.resolveEntry(input);
      const prefix = await this.#prefix();
      if (prefix === null) throw notRepo();
      return {
        before: await this.#blob(`${id}^1:${prefix}${relative}`, relative) ?? "",
        after: await this.#blob(`${id}:${prefix}${relative}`, relative) ?? "",
      };
    });
  }

  take(input: string, side: "current" | "incoming"): Promise<GitStatus> {
    return this.#inTurn(async () => {
      const { relative } = await this.#files.guard.resolveEntry(input);
      const { isRepo, files } = await this.#status();
      if (!isRepo) throw notRepo();
      if (!files.some((file) => file.path === relative && isConflict(file))) throw new CoreError("bad-request", `${relative} is not in conflict.`);
      const stage = side === "current" ? "2" : "3";
      const { stdout } = await this.#must(["ls-files", "--unmerged", "-z", "--", relative]);
      if (stdout.toString("utf8").split("\0").some((line) => line.split("\t")[0]!.endsWith(` ${stage}`))) {
        await this.#must(["checkout", "--quiet", side === "current" ? "--ours" : "--theirs", "--", relative]);
        await this.#must(["add", "--", relative]);
      } else {
        await this.#must(["rm", "--quiet", "--force", "--", relative]); // This side deleted it.
      }
      return this.#status();
    });
  }

  continue(): Promise<GitStatus> {
    return this.#inTurn(async () => {
      const { operation, files } = await this.#status();
      if (!operation) throw new CoreError("bad-request", "There is nothing to finish.");
      if (files.some(isConflict)) throw new CoreError("bad-request", "Some files are still in conflict. Settle them first.");
      return this.#stepOf([operation, "--continue"]);
    });
  }

  abort(): Promise<GitStatus> {
    return this.#inTurn(async () => {
      const { operation } = await this.#status();
      if (!operation) throw new CoreError("bad-request", "There is nothing to stop.");
      await this.#must([operation, "--abort"], "", { timeout: REMOTE_TIMEOUT_MS });
      return this.#status();
    });
  }

  /** Git calls it a failure when it stops at a conflict. Here that is a state like any other. */
  async #stepOf(args: string[]): Promise<GitStatus> {
    const result = await this.#run(args, "", { timeout: REMOTE_TIMEOUT_MS });
    const status = await this.#status();
    if (result.code !== 0 && !(status.operation && status.files.some(isConflict))) throw gitError(result);
    return status;
  }

  discard(paths: string[]): Promise<GitStatus> {
    return this.#inTurn(async () => {
      const { isRepo, files } = await this.#status();
      if (!isRepo) throw notRepo();
      const known = new Map(files.map((file) => [file.path, file]));
      const restore: string[] = [];
      const remove: string[] = [];
      // Only files that are listed: a folder, or "", would take everything in it along.
      for (const path of paths) {
        const file = known.get(path);
        if (!file || file.worktree === " ") throw new CoreError("bad-request", `${path} has no changes to discard.`);
        if (isConflict(file)) throw new CoreError("bad-request", `${path} is in conflict. Settle that first.`);
        const { relative } = await this.#files.guard.resolveEntry(path);
        (file.worktree === "?" ? remove : restore).push(relative);
      }
      if (restore.length > 0) {
        await this.#must(["restore", "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"], restore.join("\0"));
      }
      for (const path of remove) await this.#files.delete(path);
      return this.#status();
    });
  }

  async #onBranch(): Promise<{ branch: string; upstream: GitStatus["upstream"] }> {
    const { isRepo, branch, upstream } = await this.status();
    if (!isRepo) throw notRepo();
    if (branch === null) throw new CoreError("bad-request", "No branch is checked out. Create one first.");
    return { branch, upstream };
  }

  /** Not in turn: it can take minutes and does not touch the index. */
  async #remote(args: string[]): Promise<void> {
    // Nobody could answer a question about a passphrase or an unknown server.
    const ownSsh = this.#childEnv().GIT_SSH_COMMAND || this.#childEnv().GIT_SSH
      || (await this.#run(["config", "core.sshCommand"])).code === 0;
    await this.#must(args, "", { timeout: REMOTE_TIMEOUT_MS, env: ownSsh ? {} : { GIT_SSH_COMMAND: "ssh -oBatchMode=yes" } });
  }

  #onPaths(command: string[], paths: string[]): Promise<GitStatus> {
    return this.#inTurn(async () => {
      // With no path at all, Git would take the whole repository.
      if (paths.length === 0) throw new CoreError("bad-request", "No files were given.");
      const checked: string[] = [];
      for (const path of paths) checked.push((await this.#files.guard.resolveEntry(path)).relative || ".");
      if (await this.#prefix() === null) throw notRepo();
      // Through stdin, since thousands of paths do not fit on a command line.
      await this.#must([...command, "--pathspec-from-file=-", "--pathspec-file-nul"], checked.join("\0"));
      return this.#status();
    });
  }

  async #status(): Promise<GitStatus> {
    const prefix = await this.#prefix();
    if (prefix === null) return NO_REPO;
    // Without rename detection a rename is one deleted and one added file. Each
    // can then be shown, staged and unstaged by its own path.
    const operation = await this.#operation();
    const { stdout } = await this.#must([
      "status", "--porcelain=v1", "-z", "--branch", "--no-renames", "--untracked-files=all",
      // To look into a submodule, Git follows its .git file, which a command in the sandbox can change.
      ...(this.#sandboxed() ? ["--ignore-submodules=dirty"] : []), "--", ".",
    ]);
    return { isRepo: true, ...parseStatus(stdout.toString("utf8"), prefix), operation };
  }

  async #operation(): Promise<GitOperation | null> {
    const { stdout } = await this.#must(["rev-parse", "--absolute-git-dir"]);
    const dir = stdout.toString("utf8").replace(/\r?\n$/, "");
    const has = (name: string): boolean => existsSync(path.join(dir, name));
    // A rebase uses the files of the others for its own steps, so it comes first.
    if (has("rebase-merge") || (has("rebase-apply") && !has("rebase-apply/applying"))) return "rebase";
    return has("MERGE_HEAD") ? "merge" : has("CHERRY_PICK_HEAD") ? "cherry-pick" : has("REVERT_HEAD") ? "revert" : null;
  }

  /** Path of the project inside the repository ("" or "sub/"), null when there is none. */
  async #prefix(): Promise<string | null> {
    const result = await this.#run(["rev-parse", "--is-inside-work-tree", "--show-prefix"]);
    if (result.code === 0) {
      const [inside, prefix = ""] = result.stdout.toString("utf8").split("\n");
      return inside === "true" ? prefix : null;
    }
    if (/not a git repository|cannot use bare repository/i.test(result.stderr)) return null;
    throw gitError(result);
  }

  /** Content of a committed or staged file, null when there is none. */
  async #blob(name: string, shown: string): Promise<string | null> {
    const result = await this.#run(["cat-file", "blob", name]);
    return result.code === 0 ? decodeText(result.stdout, shown) : null;
  }

  async #must(args: string[], input?: string, more?: RunOptions): Promise<Result> {
    const result = await this.#run(args, input, more);
    if (result.code !== 0) throw gitError(result);
    return result;
  }

  #run(args: string[], input = "", { timeout = TIMEOUT_MS, env: extra = {} }: RunOptions = {}): Promise<Result> {
    if (madeInSandbox(this.#files.root)) return Promise.reject(new CoreError("failed", "A command in the sandbox made this repository, so Khula does not use it."));
    const env = this.#childEnv();
    for (const name of REPO_VARIABLES) delete env[name];
    Object.assign(env, {
      LC_ALL: "C", // The messages matched above must be the English ones.
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_LITERAL_PATHSPECS: "1", // A file may be called "*.ts".
      GIT_EDITOR: "true",
      GIT_PAGER: "cat",
    }, extra);
    return new Promise((resolve, reject) => {
      const child = execFile(
        "git",
        // A folder that merely looks like a repository, with its own config, is not one.
        ["-c", "safe.bareRepository=explicit", ...args],
        { cwd: this.#files.root, env, encoding: "buffer", timeout, maxBuffer: MAX_OUTPUT, windowsHide: true },
        (error, stdout, stderr) => {
          if (!error) return resolve({ code: 0, stdout, stderr: stderr.toString("utf8") });
          if (typeof error.code === "number") return resolve({ code: error.code, stdout, stderr: stderr.toString("utf8") });
          if (errnoOf(error) === "ENOENT") return reject(new CoreError("failed", "Git is not installed, or the project folder is gone."));
          reject(new CoreError("failed", error.killed ? "Git took too long and was stopped." : "Git could not run."));
        },
      );
      child.stdin?.on("error", () => {}); // Git may exit before it reads everything.
      child.stdin?.end(input);
    });
  }

  #inTurn<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(task);
    this.#queue = result.catch(() => {});
    return result;
  }
}

function notRepo(): CoreError {
  return new CoreError("bad-request", "This project is not a Git repository.");
}

function gitError(result: Result): CoreError {
  const text = result.stderr.trim() || result.stdout.toString("utf8").trim();
  return new CoreError("failed", text ? text.slice(0, 2_000) : `Git failed with code ${result.code}.`);
}

/** Parses `status --porcelain=v1 -z --branch`. */
export function parseStatus(output: string, prefix: string): Pick<GitStatus, "branch" | "upstream" | "files"> {
  const files: GitFile[] = [];
  let branch: string | null = null;
  let upstream: GitStatus["upstream"] = null;
  const records = output.split("\0");
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    if (record.startsWith("## ")) {
      branch = parseBranch(record.slice(3));
      upstream = parseUpstream(record.slice(3));
    } else if (record.length > 3) {
      const index = record[0]!;
      const worktree = record[1]!;
      const path = record.slice(3);
      // Should a rename appear in spite of --no-renames, the old path follows.
      if (index === "R" || index === "C" || worktree === "R" || worktree === "C") i++;
      if (path.startsWith(prefix)) files.push({ path: path.slice(prefix.length), index, worktree });
    }
  }
  return { branch, upstream, files };
}

function parseBranch(header: string): string | null {
  if (header.startsWith("HEAD (no branch)")) return null;
  const unborn = /^(?:No commits yet|Initial commit) on (.+)$/.exec(header);
  // A branch name can hold neither ".." nor a space.
  return (unborn?.[1] ?? header).split("...")[0]!.split(" ")[0]!;
}

function parseUpstream(header: string): GitStatus["upstream"] {
  const [, name, state = ""] = /\.\.\.(\S+)(?: \[(.+)\])?$/.exec(header) ?? [];
  if (!name) return null;
  const count = (word: string): number => Number(new RegExp(`\\b${word} (\\d+)`).exec(state)?.[1] ?? 0);
  return { name, ahead: count("ahead"), behind: count("behind"), gone: state === "gone" };
}
