import { realpathSync, statSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { CoreError, type ProjectInfo } from "../shared/protocol.ts";
import type { StateStore } from "./state.ts";
import { fsError } from "./workspace/errors.ts";
import { Git, isInside, ProjectFiles, Watcher } from "./workspace/index.ts";

const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md"];

/** The open project: its files, its Git and what the user decided about it. */
export class Project {
  readonly root: string;
  readonly files: ProjectFiles;
  readonly git: Git;
  readonly #state: StateStore;
  readonly #watcher: Watcher;

  private constructor(root: string, state: StateStore, options: ProjectOptions) {
    this.root = root;
    this.#state = state;
    const forbidden = [state.dataDir];
    this.files = new ProjectFiles(root, { forbidden, onChange: (relative) => this.#watcher.touch(relative) });
    this.git = new Git(this.files, options.childEnv, () => state.project(root).sandbox.on);
    this.#watcher = new Watcher(root, {
      forbidden,
      onChange: (paths) => {
        this.files.invalidate();
        options.onChange(paths);
      },
    });
  }

  /** Finds the real folder, which is also the key for trust. */
  static async locate(input: string): Promise<string> {
    const expanded = input === "~" || input.startsWith("~/") ? path.join(homedir(), input.slice(1)) : input;
    if (!path.isAbsolute(expanded) || expanded.includes("\0")) {
      throw new CoreError("bad-request", "Give the full path of a folder.");
    }
    try {
      const root = await realpath(expanded);
      if (!(await stat(root)).isDirectory()) throw new CoreError("bad-request", `${input} is not a folder.`);
      return root;
    } catch (error) {
      throw fsError(error, input);
    }
  }

  static open(root: string, state: StateStore, options: ProjectOptions): Project {
    if (isInside(state.dataDir, root)) {
      throw new CoreError("bad-request", "This folder holds Khula's own data and cannot be a project.");
    }
    return new Project(root, state, options);
  }

  get trusted(): boolean {
    return this.#state.project(this.root).trusted;
  }

  info(): ProjectInfo {
    return {
      root: this.root,
      name: path.basename(this.root) || this.root,
      ...structuredClone(this.#state.project(this.root)),
      tooWide: tooWide(this.root),
      instructionsFile: INSTRUCTION_FILES.find((name) => this.#isOwnFile(name)) ?? null,
    };
  }

  /** Not a link that leads out of the project. */
  #isOwnFile(name: string): boolean {
    try {
      const real = realpathSync.native(path.join(this.root, name));
      return isInside(this.root, real) && statSync(real).isFile();
    } catch {
      return false;
    }
  }

  close(): void {
    this.#watcher.close();
    this.files.close();
  }
}

/** A whole drive, or a folder with everything of the person in it. Trust would cover all of that. */
export function tooWide(root: string, home = homedir(), platform = process.platform): ProjectInfo["tooWide"] {
  const paths = platform === "win32" ? path.win32 : path.posix;
  if (paths.parse(root).root.length >= root.length) return "drive";
  if (platform === "darwin" && /^\/Volumes\/[^/]+$/.test(root)) return "drive";
  // "C:\\Users" and "/home" hold the home folder too.
  const inside = paths.relative(root, realHome(home));
  return !inside.startsWith("..") && !paths.isAbsolute(inside) ? "home" : null;
}

function realHome(home: string): string {
  try {
    return realpathSync.native(home);
  } catch {
    return home;
  }
}

export interface ProjectOptions {
  childEnv: () => NodeJS.ProcessEnv;
  onChange: (paths: string[]) => void;
}
