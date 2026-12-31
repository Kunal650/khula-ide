/**
 * Text that is in an editor and not yet in its file, kept so that a crash, a
 * power cut or a closed window does not lose it. In the user's data folder,
 * one file for each edited file, readable by the user alone.
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { Draft } from "../shared/protocol.ts";
import { holdsPrivateKey, isSecretFile } from "../shared/secret-files.ts";
import { writeAtomic } from "./workspace/atomic.ts";

const MAX_DRAFTS = 200;
const NAME = /^[0-9a-f]{32}\.json$/;
const draftSchema = z.object({ path: z.string(), content: z.string(), version: z.string(), at: z.string() });

const short = (text: string, length: number): string => createHash("sha256").update(text).digest("hex").slice(0, length);

export class Drafts {
  readonly #dir: string;
  /** One after the other, so that a drop cannot be overtaken by the save before it. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string, projectRoot: string) {
    this.#dir = path.join(dataDir, "drafts", short(projectRoot, 16));
  }

  /** Passwords and keys are not copied: for such a file there is no draft. */
  save(file: string, content: string, version: string): Promise<void> {
    if (isSecretFile(file) || holdsPrivateKey(content)) return this.drop(file);
    return this.#inTurn(async () => {
      await mkdir(this.#dir, { recursive: true, mode: 0o700 });
      const draft: Draft = { path: file, content, version, at: new Date().toISOString() };
      await writeAtomic(this.#fileOf(file), JSON.stringify(draft), 0o600);
    });
  }

  drop(file: string): Promise<void> {
    return this.#inTurn(() => rm(this.#fileOf(file), { force: true }));
  }

  /** The newest first. A damaged one is left out and stays on disk. */
  list(): Promise<Draft[]> {
    return this.#inTurn(async () => {
      const names = (await readdir(this.#dir).catch(() => [] as string[])).filter((name) => NAME.test(name));
      const found: Draft[] = [];
      for (const name of names) {
        try {
          const draft = draftSchema.parse(JSON.parse(await readFile(path.join(this.#dir, name), "utf8")));
          if (this.#fileOf(draft.path) === path.join(this.#dir, name)) found.push(draft);
        } catch {
          console.error(`Khula: the unsaved text in ${path.join(this.#dir, name)} cannot be read.`);
        }
      }
      return found.sort((a, b) => b.at.localeCompare(a.at)).slice(0, MAX_DRAFTS);
    });
  }

  #fileOf(file: string): string {
    return path.join(this.#dir, `${short(file, 32)}.json`);
  }

  #inTurn<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(task);
    this.#queue = result.catch(() => {});
    return result;
  }
}
