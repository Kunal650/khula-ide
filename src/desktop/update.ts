/** Updates, only when the person asks: Khula contacts GitHub at no other time unless they turned that on. */
import { spawn } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import path from "node:path";
import { app, type BrowserWindow, net, shell } from "electron";
import { download, findUpdate, type Release } from "./release.ts";

export interface UpdateAnswer {
  current: string;
  next: { version: string; page: string; megabytes: number | null } | null;
}

const fetch = (url: string, init?: { signal?: AbortSignal }) => net.fetch(url, init);

export class Updater {
  readonly #dir: string;
  #found: Release | null = null;
  #busy = false;
  /** Runs once Khula has closed. */
  #atQuit: (() => void) | null = null;

  constructor(dir: string) {
    this.#dir = dir;
  }

  async check(): Promise<UpdateAnswer> {
    const current = app.getVersion();
    const appImage = Boolean(process.env.APPIMAGE);
    const found = this.#found = await findUpdate(fetch, current, { platform: process.platform, arch: process.arch, appImage });
    return { current, next: found && { version: found.version, page: found.page, megabytes: found.file && Math.ceil(found.file.size / 1e6) } };
  }

  /** Returns what the person has to do now, if anything is left to do. */
  async install(window: BrowserWindow): Promise<string> {
    const release = this.#found;
    if (!release?.file) throw new Error("Look for a new version first.");
    if (this.#busy) throw new Error("The new version is being downloaded already.");
    this.#busy = true;
    try {
      // Only the latest download is kept.
      await rm(this.#dir, { recursive: true, force: true });
      await mkdir(this.#dir, { recursive: true, mode: 0o700 });
      const file = path.join(await mkdtemp(path.join(this.#dir, "v")), release.file.name);
      await download(fetch, release, file, (share) => { if (!window.isDestroyed()) window.setProgressBar(share); });
      return await this.#hand(file, release.version);
    } finally {
      this.#busy = false;
      if (!window.isDestroyed()) window.setProgressBar(-1);
    }
  }

  quitting(): void {
    this.#atQuit?.();
    this.#atQuit = null;
  }

  async #hand(file: string, version: string): Promise<string> {
    if (process.platform === "win32") {
      this.#atQuit = () => { spawn(file, [], { detached: true, stdio: "ignore" }).on("error", () => {}).unref(); };
      return `Khula ${version} is downloaded and checked. Its installer starts as soon as you close Khula.`;
    }
    if (process.platform === "darwin") {
      const problem = await shell.openPath(file);
      if (problem) throw new Error(problem);
      return `Khula ${version} is downloaded and checked. Quit Khula, then drag the new one to Applications.`;
    }
    const own = process.env.APPIMAGE;
    if (own && file.endsWith(".AppImage")) {
      const beside = `${own}.new`;
      try {
        await copyFile(file, beside);
        await chmod(beside, 0o755);
        // The running program keeps the old file until it ends.
        await rename(beside, own);
        return `Khula ${version} is in place. Close Khula and open it again.`;
      } catch {
        await rm(beside, { force: true }).catch(() => {});
      }
    }
    shell.showItemInFolder(file);
    return `Khula ${version} is downloaded and checked: ${file}. Install it with your package manager, then open Khula again.`;
  }
}
