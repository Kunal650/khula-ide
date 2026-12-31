import { execFile } from "node:child_process";
import { CoreError, type GitFile, type GitStatus } from "../../shared/protocol.ts";
import { errnoOf } from "./errors.ts";
import { decodeText, type ProjectFiles } from "./files.ts";

const TIMEOUT_MS = 60_000;
const MAX_OUTPUT = 64 * 1024 * 1024;
/** Set when Khula itself was started from a Git hook; they would redirect every call. */
const REPO_VARIABLES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR", "GIT_NAMESPACE"];

export const NO_REPO: GitStatus = { isRepo: false, branch: null, files: [] };

interface Result {
  code: number;
  stdout: Buffer;
  stderr: string;
}

/** Git for one project. Only call it for a trusted one: Git runs programs that the repository names. */
export class Git {
  readonly #files: ProjectFiles;
  readonly #childEnv: () => NodeJS.ProcessEnv;
  /** One at a time, as Git fails when its index is locked. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(files: ProjectFiles, childEnv: () => NodeJS.ProcessEnv) {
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
    const { stdout } = await this.#must([
      "status", "--porcelain=v1", "-z", "--branch", "--no-renames", "--untracked-files=all", "--", ".",
    ]);
    return { isRepo: true, ...parseStatus(stdout.toString("utf8"), prefix) };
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

  async #must(args: string[], input?: string): Promise<Result> {
    const result = await this.#run(args, input);
    if (result.code !== 0) throw gitError(result);
    return result;
  }

  #run(args: string[], input = ""): Promise<Result> {
    const env = this.#childEnv();
    for (const name of REPO_VARIABLES) delete env[name];
    Object.assign(env, {
      LC_ALL: "C", // The messages matched above must be the English ones.
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_LITERAL_PATHSPECS: "1", // A file may be called "*.ts".
      GIT_EDITOR: "true",
      GIT_PAGER: "cat",
    });
    return new Promise((resolve, reject) => {
      const child = execFile(
        "git",
        // A folder that merely looks like a repository, with its own config, is not one.
        ["-c", "safe.bareRepository=explicit", ...args],
        { cwd: this.#files.root, env, encoding: "buffer", timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT, windowsHide: true },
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
export function parseStatus(output: string, prefix: string): { branch: string | null; files: GitFile[] } {
  const files: GitFile[] = [];
  let branch: string | null = null;
  const records = output.split("\0");
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    if (record.startsWith("## ")) {
      branch = parseBranch(record.slice(3));
    } else if (record.length > 3) {
      const index = record[0]!;
      const worktree = record[1]!;
      const path = record.slice(3);
      // Should a rename appear in spite of --no-renames, the old path follows.
      if (index === "R" || index === "C" || worktree === "R" || worktree === "C") i++;
      if (path.startsWith(prefix)) files.push({ path: path.slice(prefix.length), index, worktree });
    }
  }
  return { branch, files };
}

function parseBranch(header: string): string | null {
  if (header.startsWith("HEAD (no branch)")) return null;
  const unborn = /^(?:No commits yet|Initial commit) on (.+)$/.exec(header);
  // A branch name can hold neither ".." nor a space.
  return (unborn?.[1] ?? header).split("...")[0]!.split(" ")[0]!;
}
