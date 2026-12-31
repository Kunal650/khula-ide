import { randomBytes } from "node:crypto";
import { open, rename, rm } from "node:fs/promises";
import path from "node:path";

const TEMP_NAME = /^\.khula-[0-9a-f]{12}\.tmp$/;

/** True for the short-lived files that writeAtomic leaves next to its target. */
export function isTempName(name: string): boolean {
  return TEMP_NAME.test(name);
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
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}
