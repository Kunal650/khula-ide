/**
 * Git runs programs that a repository's configuration names, and Khula asks Git
 * for the state of the project all the time. In the sandbox .git cannot be
 * changed, but where there is none yet, Linux and Windows cannot forbid to make
 * one. So Khula does not use a repository that appeared while a command ran in
 * the sandbox, and renames it when the command has ended.
 */
import { existsSync } from "node:fs";
import { lstat, rename } from "node:fs/promises";
import path from "node:path";

/** Projects without .git, and how many commands run in their sandbox. */
const without = new Map<string, number>();

export const madeInSandbox = (root: string): boolean => without.has(root) && existsSync(path.join(root, ".git"));

/** Call it before the command starts, and the result when it has ended. That gives the new name, if there is one. */
export function watchForGit(root: string): () => Promise<string | null> {
  const count = without.get(root);
  if (count === undefined && existsSync(path.join(root, ".git"))) return async () => null;
  without.set(root, (count ?? 0) + 1);
  let over = false;
  return async () => {
    if (over) return null;
    over = true;
    const left = without.get(root)! - 1;
    if (left > 0) { without.set(root, left); return null; }
    try {
      const git = path.join(root, ".git");
      if (!(await lstat(git).catch(() => null))) return null;
      const name = `git-from-sandbox-${Date.now()}`;
      await rename(git, path.join(root, name));
      return name;
    } finally {
      // Kept when the renaming failed: then it still must not be used.
      if (!madeInSandbox(root)) without.delete(root);
    }
  };
}
