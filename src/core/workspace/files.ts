import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { CoreError, type FileContent, type FileEntry } from "../../shared/protocol.ts";
import type { Workspace } from "../interfaces.ts";
import { dropStale, isTempName, writeAtomic, whileInUse } from "./atomic.ts";
import { errnoOf, fsError } from "./errors.ts";
import { isInside, PathGuard, type ResolvedPath } from "./paths.ts";
import { Searcher } from "./search.ts";

export const MAX_FILE_BYTES = 5 * 1024 * 1024;

const byName = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

function hash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Text of a file, unchanged, or an error that says why it is not shown. */
export function decodeText(bytes: Uint8Array, shown: string): string {
  if (bytes.length > MAX_FILE_BYTES) throw tooLarge(shown);
  if (bytes.includes(0)) throw new CoreError("bad-request", `${shown} is a binary file, so it cannot be shown as text.`);
  try {
    // Strict, because saving text with replacement characters would damage the
    // file. ignoreBOM keeps the byte order mark in the text.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new CoreError("bad-request", `${shown} is not UTF-8 text, so Khula cannot edit it safely.`);
  }
}

function tooLarge(shown: string): CoreError {
  return new CoreError("bad-request", `${shown} is larger than 5 MB, so Khula does not open it.`);
}

/**
 * Makes the folders above a path. On Windows, asking for a drive root such as
 * `D:\` is refused although it exists, so an existing folder is left alone.
 */
export async function makeParents(absolute: string): Promise<void> {
  const dir = path.dirname(absolute);
  if ((await stat(dir).catch(() => null))?.isDirectory()) return;
  await mkdir(dir, { recursive: true });
}

export class ProjectFiles implements Workspace {
  readonly root: string;
  readonly guard: PathGuard;
  readonly #search: Searcher;
  readonly #onChange: (relative: string) => void;
  /** Last write per file, so that "check the version, then save" is one step. */
  readonly #writes = new Map<string, Promise<unknown>>();

  constructor(root: string, options: { forbidden?: readonly string[]; onChange?: (relative: string) => void } = {}) {
    this.root = root;
    this.guard = new PathGuard(root, options.forbidden);
    this.#search = new Searcher({ root, forbidden: this.guard.forbidden });
    this.#onChange = options.onChange ?? (() => {});
  }

  close(): void {
    this.#search.close();
  }

  /** Something changed on disk outside this class. */
  invalidate(): void {
    this.#search.invalidate();
  }

  resolve(input: string): Promise<ResolvedPath> {
    return this.guard.resolve(input);
  }

  async list(input: string): Promise<FileEntry[]> {
    const { relative, absolute } = await this.resolve(input);
    try {
      const entries = await readdir(absolute, { withFileTypes: true });
      for (const { name } of entries) if (isTempName(name)) void dropStale(path.join(absolute, name));
      const shown = entries.filter((entry) => entry.name.toLowerCase() !== ".git" && !isTempName(entry.name));
      const result = await Promise.all(shown.map(async (entry): Promise<FileEntry> => {
        const child = relative ? `${relative}/${entry.name}` : entry.name;
        const isDir = entry.isDirectory() || (entry.isSymbolicLink() && await this.#linksToDir(child));
        return { name: entry.name, path: child, type: isDir ? "dir" : "file" };
      }));
      return result.sort((a, b) =>
        a.type === b.type ? byName.compare(a.name, b.name) : a.type === "dir" ? -1 : 1);
    } catch (error) {
      throw fsError(error, relative);
    }
  }

  async #linksToDir(relative: string): Promise<boolean> {
    try {
      return (await stat((await this.resolve(relative)).absolute)).isDirectory();
    } catch {
      return false; // Broken, or leads out of the project: opening it gives the reason.
    }
  }

  async read(input: string): Promise<FileContent> {
    const { relative, absolute } = await this.resolve(input);
    const bytes = await this.#readBytes(relative, absolute);
    return { path: relative, content: decodeText(bytes, relative), version: hash(bytes) };
  }

  async #readBytes(relative: string, absolute: string, maxBytes = MAX_FILE_BYTES): Promise<Buffer> {
    try {
      // The path is already free of links. NOFOLLOW catches one put there since
      // the check, NONBLOCK keeps a pipe without a writer from hanging the read.
      const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
      const handle = await open(absolute, flags);
      try {
        const info = await handle.stat();
        if (info.isDirectory()) throw new CoreError("bad-request", `${relative || "The project"} is a folder.`);
        if (!info.isFile()) throw new CoreError("bad-request", `${relative} is not a regular file.`);
        if (info.size > maxBytes) throw tooLarge(relative);
        return await handle.readFile();
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (errnoOf(error) === "ELOOP") throw new CoreError("outside-project", `${relative} is a link.`);
      throw fsError(error, relative);
    }
  }

  async write(input: string, content: string, baseVersion?: string): Promise<FileContent> {
    const target = await this.resolve(input);
    this.guard.assertChangeable(target);
    const { relative, absolute } = target;
    if (relative === "") throw new CoreError("bad-request", "The project is a folder.");
    const bytes = Buffer.from(content, "utf8");
    if (bytes.length > MAX_FILE_BYTES) throw tooLarge(relative);

    return this.#inTurn(absolute, async () => {
      try {
        const existing = await stat(absolute).catch((error: unknown) => {
          if (errnoOf(error) === "ENOENT") return null;
          throw error;
        });
        if (existing && !existing.isFile()) {
          throw new CoreError("bad-request", `${relative} is ${existing.isDirectory() ? "a folder" : "not a regular file"}.`);
        }
        if (baseVersion !== undefined) {
          const current = existing && hash(await this.#readBytes(relative, absolute, Infinity));
          if (current !== baseVersion) {
            throw new CoreError("conflict", `${relative} was ${existing ? "changed" : "deleted"} on disk since it was opened.`);
          }
        }
        // The rename below needs no write permission on the file, so ask for it here.
        if (existing) await access(absolute, constants.W_OK);
        else await makeParents(absolute);
        await writeAtomic(absolute, bytes, existing ? existing.mode & 0o7777 : undefined);
      } catch (error) {
        throw fsError(error, relative);
      }
      this.#changed(relative);
      return { path: relative, content, version: hash(bytes) };
    });
  }

  async create(input: string, type: "file" | "dir"): Promise<FileEntry> {
    const target = await this.resolve(input);
    this.guard.assertChangeable(target);
    const { relative, absolute } = target;
    if (relative === "") throw new CoreError("bad-request", "A name is needed.");
    try {
      await makeParents(absolute);
      if (type === "dir") await mkdir(absolute);
      else await (await open(absolute, "wx")).close();
    } catch (error) {
      throw fsError(error, relative);
    }
    this.#changed(relative);
    return { name: path.posix.basename(relative), path: relative, type };
  }

  async rename(from: string, to: string): Promise<FileEntry> {
    const source = await this.guard.resolveEntry(from);
    const target = await this.guard.resolveEntry(to);
    this.#assertMovable(source);
    this.guard.assertChangeable(target);
    if (target.relative === "") throw new CoreError("bad-request", "A name is needed.");
    if (source.absolute !== target.absolute && isInside(source.absolute, target.absolute)) {
      throw new CoreError("bad-request", "A folder cannot be moved into itself.");
    }
    let info;
    try {
      info = await lstat(source.absolute);
      const taken = await lstat(target.absolute).catch(() => null);
      // On a disk that ignores case, "a" to "A" finds the file itself.
      if (taken && !(taken.ino === info.ino && taken.dev === info.dev)) {
        throw new CoreError("bad-request", `${target.relative} already exists.`);
      }
      await makeParents(target.absolute);
      await whileInUse(() => rename(source.absolute, target.absolute));
    } catch (error) {
      throw fsError(error, source.relative);
    }
    this.#changed(source.relative);
    this.#changed(target.relative);
    return {
      name: path.posix.basename(target.relative),
      path: target.relative,
      type: info.isDirectory() ? "dir" : "file",
    };
  }

  async delete(input: string): Promise<void> {
    const target = await this.guard.resolveEntry(input);
    this.#assertMovable(target);
    try {
      // Removes a link itself, never what it points to.
      await rm(target.absolute, { recursive: true });
    } catch (error) {
      throw fsError(error, target.relative);
    }
    this.#changed(target.relative);
  }

  async exists(input: string): Promise<boolean> {
    const { absolute } = await this.resolve(input);
    return lstat(absolute).then(() => true, () => false);
  }

  searchText(q: Parameters<Workspace["searchText"]>[0]): ReturnType<Workspace["searchText"]> {
    return this.#search.text(q);
  }

  /** What replacing would change. */
  searchReplace(q: Parameters<Searcher["replace"]>[0], replacement: string): ReturnType<Searcher["replace"]> {
    return this.#search.replace(q, replacement);
  }

  searchFiles(query: string, limit?: number): Promise<string[]> {
    return this.#search.files(query, limit);
  }

  #assertMovable(target: ResolvedPath): void {
    if (target.absolute === this.root) throw new CoreError("bad-request", "The project folder itself cannot be moved or deleted.");
    this.guard.assertChangeable(target);
    if (this.guard.forbidden.some((dir) => isInside(target.absolute, dir))) {
      throw new CoreError("outside-project", "This folder contains Khula's own data.");
    }
  }

  #changed(relative: string): void {
    this.invalidate();
    this.#onChange(relative);
  }

  #inTurn<T>(key: string, task: () => Promise<T>): Promise<T> {
    const result = (this.#writes.get(key) ?? Promise.resolve()).then(task);
    const settled = result.catch(() => {}).then(() => {
      if (this.#writes.get(key) === settled) this.#writes.delete(key);
    });
    this.#writes.set(key, settled);
    return result;
  }
}
