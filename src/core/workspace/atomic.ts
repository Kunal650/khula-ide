import { randomBytes } from "node:crypto";
import { lstat, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { errnoOf } from "./errors.ts";

const TEMP_NAME = /^\.khula-[0-9a-f]{12}\.tmp$/;

/** True for the short-lived files that writeAtomic leaves next to its target. */
export function isTempName(name: string): boolean {
  return TEMP_NAME.test(name);
}

const STALE_MS = 3_600_000;

/** Removes what a crash left behind, but not what another Khula may be writing now. */
export async function dropStale(temp: string): Promise<void> {
  try {
    const { mtimeMs } = await lstat(temp);
    if (Date.now() - mtimeMs > STALE_MS) await rm(temp);
  } catch { /* gone already, or not ours to remove */ }
}

/**
 * Windows refuses to replace a file that another program is reading at that
 * moment, such as a virus scanner or a language server, and calls it a missing
 * permission. It passes within moments, so the step is tried again for a second.
 */
export async function whileInUse<T>(step: () => Promise<T>, platform: NodeJS.Platform = process.platform): Promise<T> {
  for (let wait = 10; ; wait *= 2) {
    try {
      return await step();
    } catch (error) {
      if (platform !== "win32" || wait > 640 || !["EPERM", "EACCES", "EBUSY"].includes(errnoOf(error) ?? "")) throw error;
    }
    await sleep(wait);
  }
}

/** Replaces a file in one step, so a reader or a crash never sees half of it. */
export async function writeAtomic(target: string, data: string | Uint8Array, mode?: number): Promise<void> {
  const temp = path.join(path.dirname(target), `.khula-${randomBytes(6).toString("hex")}.tmp`);
  try {
    const handle = await open(temp, "wx", mode ?? 0o666);
    try {
      await handle.writeFile(data);
      // The umask applied to open(); an existing file's mode must survive exactly.
      if (mode !== undefined) await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await whileInUse(() => rename(temp, target));
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}
