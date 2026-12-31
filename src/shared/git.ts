import type { GitFile } from "./protocol.ts";

/** Git could not merge this file by itself. Both sides may have added it ("AA") or deleted it ("DD"). */
export const isConflict = ({ index, worktree }: Pick<GitFile, "index" | "worktree">): boolean =>
  index === "U" || worktree === "U" || (index === worktree && "AD".includes(index));

/** One place where the two sides differ. Lines count from 1; `end` is the last marker. */
export interface ConflictPlace {
  start: number;
  /** Of the common ancestor, when Git is set to show it. */
  base: number | null;
  middle: number;
  end: number;
  /** What Git calls the sides, such as "HEAD" and "origin/main". */
  current: string;
  incoming: string;
}

/** The places marked in a text. A marker without its partners is ordinary text. */
export function findConflicts(lines: readonly string[]): ConflictPlace[] {
  const found: ConflictPlace[] = [];
  let open: { start: number; base: number | null; middle: number; current: string } | null = null;
  lines.forEach((raw, i) => {
    const line = raw.replace(/\r$/, "");
    if (/^<{7}( |$)/.test(line)) open = { start: i + 1, base: null, middle: 0, current: line.slice(8) };
    else if (!open) return;
    else if (/^\|{7}( |$)/.test(line) && !open.middle && open.base === null) open.base = i + 1;
    else if (line === "=======" && !open.middle) open.middle = i + 1;
    else if (/^>{7}( |$)/.test(line) && open.middle) {
      found.push({ ...open, end: i + 1, incoming: line.slice(8) });
      open = null;
    }
  });
  return found;
}
