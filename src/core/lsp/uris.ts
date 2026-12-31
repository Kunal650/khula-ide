import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Translates between project paths and the file: addresses that servers use. */
export class Uris {
  readonly #root: string;
  readonly #windows: boolean;
  readonly #path: typeof path.posix;
  readonly root: string;

  /** `root` must be a real path: servers answer with those. */
  constructor(root: string, windows = process.platform === "win32") {
    this.#root = root;
    this.#windows = windows;
    this.#path = windows ? path.win32 : path.posix;
    this.root = pathToFileURL(root, { windows }).href;
  }

  toUri(relative: string): string {
    return pathToFileURL(this.#path.join(this.#root, relative), { windows: this.#windows }).href;
  }

  /** Null for anything that is not a file below the root. */
  toPath(uri: unknown): string | null {
    if (typeof uri !== "string" || uri.length > 20_000 || !/^file:/i.test(uri)) return null;
    let absolute: string;
    try {
      absolute = fileURLToPath(uri, { windows: this.#windows });
    } catch {
      return null;
    }
    if (absolute.includes("\0")) return null;
    // On Windows this also ignores the case of the drive letter.
    const relative = this.#path.relative(this.#root, absolute);
    if (relative === "" || relative === ".." || relative.startsWith(`..${this.#path.sep}`) || this.#path.isAbsolute(relative)) return null;
    return relative.split(this.#path.sep).join("/");
  }
}
