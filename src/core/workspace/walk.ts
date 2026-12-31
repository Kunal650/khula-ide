import { constants, closeSync, fstatSync, openSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import ignore, { type Ignore } from "ignore";
import { isTempName } from "./atomic.ts";

/** Folders that search and the watcher never enter, whatever .gitignore says. */
export const SKIPPED_DIRS: ReadonlySet<string> = new Set([".git", "node_modules"]);

interface Level {
  /** Folder of the .gitignore, relative to the root, "" or ending in "/". */
  base: string;
  rules: Ignore;
}

const MAX_IGNORE_BYTES = 1024 * 1024;

/** Reads a regular file without following a link. Null when it is not one, or too big. */
export function readRegular(file: string, maxBytes: number): Buffer | null {
  let fd: number;
  try {
    // Non-blocking, so that a pipe with no writer cannot stop us here.
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    return stat.isFile() && stat.size <= maxBytes ? readFileSync(fd) : null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function parseRules(file: string, base: string): Level | null {
  const content = readRegular(file, MAX_IGNORE_BYTES);
  if (!content) return null;
  // Git matches case on Linux and not on the other two, by default.
  const rules = ignore({ ignorecase: process.platform !== "linux" });
  return { base, rules: rules.add(content.toString("utf8").replace(/^\uFEFF/, "")) };
}

function isIgnored(levels: readonly Level[], relative: string): boolean {
  // The deepest .gitignore that says anything about the path decides.
  for (let i = levels.length - 1; i >= 0; i--) {
    const level = levels[i]!;
    const verdict = level.rules.test(relative.slice(level.base.length));
    if (verdict.ignored) return true;
    if (verdict.unignored) return false;
  }
  return false;
}

/**
 * Yields the project's files as relative paths, in a stable order. Honours
 * nested .gitignore files and does not follow links. Synchronous: call it only
 * from the search worker.
 */
export function* walkFiles(root: string, forbidden: readonly string[], onStep: () => void): Generator<string> {
  const exclude = parseRules(path.join(root, ".git/info/exclude"), "");
  yield* visit("", exclude ? [exclude] : []);

  function* visit(base: string, levels: readonly Level[]): Generator<string> {
    onStep();
    const absolute = path.resolve(root, base);
    if (forbidden.includes(absolute)) return;
    let entries;
    try {
      entries = readdirSync(absolute, { withFileTypes: true });
    } catch {
      return; // No permission, or deleted meanwhile.
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    if (entries.some((entry) => entry.name === ".gitignore" && entry.isFile())) {
      const level = parseRules(path.join(absolute, ".gitignore"), base);
      if (level) levels = [...levels, level];
    }
    for (const entry of entries) {
      if (entry.isFile() && !isTempName(entry.name) && !isIgnored(levels, base + entry.name)) yield base + entry.name;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIPPED_DIRS.has(entry.name)) continue;
      const dir = `${base}${entry.name}/`;
      if (!isIgnored(levels, dir)) yield* visit(dir, levels);
    }
  }
}
