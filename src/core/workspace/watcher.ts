import { type FSWatcher, watch } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { isTempName } from "./atomic.ts";
import { SKIPPED_DIRS } from "./walk.ts";

const DEBOUNCE_MS = 100;
/** During constant change, report at least this often. */
const MAX_DELAY_MS = 1_000;
const MAX_REPORTED = 1_000;
const DEFAULT_MAX_DIRS = 8_000;

/**
 * Reports changed paths, relative to the root. More than MAX_REPORTED at once are
 * reported as [""], which stands for "anything may have changed".
 *
 * macOS and Windows watch a whole tree with one handle. Linux needs one per
 * folder and allows a limited number, so there the watcher skips node_modules and
 * stops adding folders at the limit; changes in the rest go unreported.
 */
export class Watcher {
  readonly #root: string;
  readonly #forbidden: readonly string[];
  readonly #onChange: (paths: string[]) => void;
  readonly #maxDirs: number;
  readonly #dirs = new Map<string, FSWatcher>();
  readonly #pending = new Set<string>();
  #timer: NodeJS.Timeout | null = null;
  #firstPendingAt = 0;
  #closed = false;
  #full = false;
  /** Resolves when the first scan is over. */
  readonly ready: Promise<void>;

  constructor(root: string, options: {
    onChange: (paths: string[]) => void;
    forbidden?: readonly string[];
    maxDirs?: number;
  }) {
    this.#root = root;
    this.#onChange = options.onChange;
    this.#forbidden = options.forbidden ?? [];
    this.#maxDirs = options.maxDirs ?? DEFAULT_MAX_DIRS;
    this.ready = process.platform === "linux" ? this.#addTree("", false) : this.#watchAll();
  }

  /** True when some folders are not watched because of a limit. */
  get limited(): boolean {
    return this.#full;
  }

  /** Reports a change that Khula made itself, watched or not. */
  touch(relative: string): void {
    if (this.#closed || this.#skips(relative)) return;
    if (this.#pending.size === 0) this.#firstPendingAt = Date.now();
    if (this.#pending.size <= MAX_REPORTED) this.#pending.add(relative);
    if (this.#timer) clearTimeout(this.#timer);
    const left = this.#firstPendingAt + MAX_DELAY_MS - Date.now();
    this.#timer = setTimeout(() => this.#flush(), Math.max(0, Math.min(DEBOUNCE_MS, left)));
    this.#timer.unref();
  }

  close(): void {
    this.#closed = true;
    if (this.#timer) clearTimeout(this.#timer);
    for (const watcher of this.#dirs.values()) watcher.close();
    this.#dirs.clear();
  }

  #flush(): void {
    this.#timer = null;
    const paths = this.#pending.size > MAX_REPORTED ? [""] : [...this.#pending];
    this.#pending.clear();
    this.#onChange(paths);
  }

  #skips(relative: string): boolean {
    const parts = relative.split("/");
    if (parts.some((part) => SKIPPED_DIRS.has(part)) || isTempName(parts.at(-1)!)) return true;
    return this.#forbidden.length > 0 && this.#forbidden.some((dir) => {
      const absolute = path.join(this.#root, relative);
      return absolute === dir || absolute.startsWith(dir + path.sep);
    });
  }

  async #watchAll(): Promise<void> {
    try {
      const watcher = watch(this.#root, { recursive: true }, (_event, name) => {
        this.touch(name === null ? "" : name.split(path.sep).join("/"));
      });
      watcher.on("error", () => { this.#full = true; });
      this.#dirs.set("", watcher);
    } catch {
      this.#full = true;
    }
  }

  /** Breadth first, so that a limit cuts off the deepest folders. */
  async #addTree(start: string, report: boolean): Promise<void> {
    const queue = [start];
    for (let i = 0; i < queue.length; i++) {
      const dir = queue[i]!;
      if (this.#closed || !this.#addDir(dir)) return;
      let entries;
      try {
        entries = await readdir(path.join(this.#root, dir), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const child = dir ? `${dir}/${entry.name}` : entry.name;
        if (this.#skips(child)) continue;
        // These appeared before the watcher on their folder did.
        if (report) this.touch(child);
        if (entry.isDirectory()) queue.push(child);
      }
    }
  }

  /** False when no more folders can be watched. */
  #addDir(dir: string): boolean {
    if (this.#dirs.has(dir)) return true;
    if (this.#dirs.size >= this.#maxDirs) this.#full = true;
    if (this.#full) return false;
    try {
      const watcher = watch(path.join(this.#root, dir), (event, name) => this.#onEvent(dir, event, name));
      watcher.on("error", () => this.#removeTree(dir));
      this.#dirs.set(dir, watcher);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOSPC" || code === "EMFILE" || code === "ENFILE") {
        this.#full = true;
        return false;
      }
    }
    return true;
  }

  #onEvent(dir: string, event: string, name: string | null): void {
    if (this.#closed) return;
    if (name === null) return this.touch(dir);
    const relative = dir ? `${dir}/${name}` : name;
    if (this.#skips(relative)) return;
    this.touch(relative);
    // "rename" covers creation, deletion and moves: look at what is there now.
    if (event === "rename") void this.#rescan(relative);
  }

  async #rescan(relative: string): Promise<void> {
    const isDir = await lstat(path.join(this.#root, relative)).then((stat) => stat.isDirectory(), () => false);
    // A folder that was replaced needs new watchers, as the old ones follow the old folder.
    if (this.#dirs.has(relative)) this.#removeTree(relative);
    if (isDir) await this.#addTree(relative, true);
  }

  #removeTree(dir: string): void {
    for (const [key, watcher] of this.#dirs) {
      if (key !== dir && !key.startsWith(`${dir}/`)) continue;
      watcher.close();
      this.#dirs.delete(key);
    }
  }
}
