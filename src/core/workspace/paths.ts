import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { CoreError } from "../../shared/protocol.ts";
import { errnoOf, fsError } from "./errors.ts";

export interface ResolvedPath {
  /** Normalised, relative to the root, with "/". Empty for the root itself. */
  relative: string;
  /** Free of symlinks (except a last one that resolveEntry was asked to keep). */
  absolute: string;
}

export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Confines paths to a project. `root` must already be a real path.
 * `forbidden` are real paths that stay closed even inside the root: Khula's own
 * data folder, which holds the trust decisions and is inside the project when
 * someone opens their home folder.
 */
export class PathGuard {
  readonly root: string;
  readonly forbidden: readonly string[];

  constructor(root: string, forbidden: readonly string[] = []) {
    this.root = root;
    this.forbidden = forbidden;
  }

  /** Lexical check only: use where the file may not exist and is not touched. */
  normalise(input: string): string {
    if (input.includes("\0")) throw new CoreError("bad-request", "The path contains an invalid character.");
    // "name:stream" addresses a hidden data stream of a file on Windows.
    if (process.platform === "win32" && path.relative(path.parse(input).root, input).includes(":")) {
      throw new CoreError("bad-request", "The path contains an invalid character.");
    }
    const absolute = path.resolve(this.root, input);
    if (!isInside(this.root, absolute)) throw outside(input);
    return path.relative(this.root, absolute).split(path.sep).join("/");
  }

  /** Follows every symlink. For reading and writing content. */
  async resolve(input: string): Promise<ResolvedPath> {
    const relative = this.normalise(input);
    const absolute = await this.#real(path.join(this.root, relative), input);
    this.#check(absolute, input);
    return { relative, absolute };
  }

  /** Follows symlinks in the parents only. For deleting or renaming the entry itself. */
  async resolveEntry(input: string): Promise<ResolvedPath> {
    const relative = this.normalise(input);
    if (relative === "") return { relative, absolute: this.root };
    const lexical = path.join(this.root, relative);
    const parent = await this.#real(path.dirname(lexical), input);
    const absolute = path.join(parent, path.basename(lexical));
    this.#check(absolute, input);
    return { relative, absolute };
  }

  /** Git runs hooks and programs named in .git, so nothing here may change it. */
  assertChangeable(target: ResolvedPath): void {
    const real = path.relative(this.root, target.absolute).split(path.sep);
    if ([...real, ...target.relative.split("/")].some((part) => part.toLowerCase() === ".git")) {
      throw new CoreError("outside-project", "Khula does not change files inside .git.");
    }
  }

  isForbidden(absolute: string): boolean {
    return this.forbidden.some((dir) => isInside(dir, absolute));
  }

  #check(absolute: string, input: string): void {
    if (!isInside(this.root, absolute)) throw outside(input);
    if (this.isForbidden(absolute)) {
      throw new CoreError("outside-project", "This folder holds Khula's own data and is closed to projects.");
    }
  }

  /** realpath of the nearest existing parent, plus the part that does not exist yet. */
  async #real(absolute: string, input: string): Promise<string> {
    const missing: string[] = [];
    let current = absolute;
    for (;;) {
      try {
        return path.join(await realpath(current), ...missing);
      } catch (error) {
        if (errnoOf(error) !== "ENOENT") throw fsError(error, input);
      }
      // It may be a link to something missing. Writing would then create the
      // target, wherever that is.
      if (await lstat(current).then(() => true, () => false)) {
        throw new CoreError("outside-project", `${input} is a broken link.`);
      }
      const parent = path.dirname(current);
      if (parent === current) throw outside(input);
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

function outside(input: string): CoreError {
  return new CoreError("outside-project", `${input} is outside the project.`);
}
