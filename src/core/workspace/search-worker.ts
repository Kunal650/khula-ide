/**
 * Runs in a worker thread. The user's pattern and the project's .gitignore are
 * both able to send a regular expression into exponential backtracking, and only
 * a separate thread can be stopped when that happens. So the code here is
 * synchronous and just reports a sign of life between steps.
 */
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import type { SearchMatch, TextEdit } from "../../shared/protocol.ts";
import { fuzzyRank } from "./fuzzy.ts";
import { isSecretFile } from "../../shared/secret-files.ts";
import type { SearchJob, SearchReply, SearchWorkerData } from "./search.ts";
import { readRegular, walkFiles } from "./walk.ts";

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 200_000;
const MAX_LINE_SHOWN = 400;
const LIST_TTL_MS = 5_000;

const { root, forbidden } = workerData as SearchWorkerData;
const port = parentPort!;
let lastBeat = 0;
let listed: { at: number; generation: number; files: string[] } | null = null;

function beat(): void {
  const now = Date.now();
  if (now - lastBeat < 100) return;
  lastBeat = now;
  port.postMessage({ type: "alive" } satisfies SearchReply);
}

/** The text of each file that a search looks at, or null for one that it leaves out. */
function* texts(leaveOut: (file: string) => boolean): Generator<{ file: string; lines: string[] | null }> {
  for (const file of walkFiles(root, forbidden, beat)) {
    beat();
    if (leaveOut(file)) {
      yield { file, lines: null };
      continue;
    }
    const bytes = readRegular(path.join(root, file), MAX_FILE_BYTES);
    if (!bytes || bytes.includes(0)) continue;
    yield { file, lines: bytes.toString("utf8").replace(/^\uFEFF/, "").split(/\r\n|\n|\r/) };
  }
}

function replaceText(job: Extract<SearchJob, { type: "replace" }>): { edits: (TextEdit & { path: string })[]; truncated: boolean } {
  const edits: (TextEdit & { path: string })[] = [];
  const deadline = Date.now() + job.budgetMs;
  const pattern = new RegExp(job.source, job.flags);
  for (const { file, lines } of texts(() => false)) {
    if (Date.now() > deadline) return { edits, truncated: true };
    for (const [i, line] of (lines ?? []).entries()) {
      if (i % 200 === 199) beat();
      pattern.lastIndex = 0;
      for (let hit = pattern.exec(line); hit; hit = pattern.exec(line)) {
        if (hit[0] === "") pattern.lastIndex++;
        const newText = job.template ? expand(job.replacement, hit) : job.replacement;
        if (newText === hit[0]) continue;
        if (edits.length >= job.limit) return { edits, truncated: true };
        const at = { line: i + 1, column: hit.index + 1 };
        edits.push({ path: file, range: { start: at, end: { line: at.line, column: at.column + hit[0].length } }, newText });
      }
    }
  }
  return { edits, truncated: false };
}

/** What String.replace makes of a replacement, and \\n and \\t, which cannot be typed in a one-line field. */
function expand(template: string, hit: RegExpExecArray): string {
  return template.replace(/\\([nt\\])|\$(?:([$&])|(\d\d?)|<([^>]*)>)/g, (all, escape?: string, sign?: string, number?: string, name?: string) => {
    if (escape) return { n: "\n", t: "\t" }[escape] ?? "\\";
    if (sign) return sign === "$" ? "$" : hit[0];
    if (name !== undefined) return hit.groups ? hit.groups[name] ?? "" : all;
    // "$12" is group 12, or group 1 and a "2" when there are fewer.
    for (const digits of [number!, number![0]!]) {
      if (Number(digits) > 0 && Number(digits) < hit.length) return (hit[Number(digits)] ?? "") + number!.slice(digits.length);
    }
    return all;
  });
}

function searchText(job: Extract<SearchJob, { type: "text" }>): { matches: SearchMatch[]; truncated: boolean; skipped?: number } {
  const matches: SearchMatch[] = [];
  let skipped = 0;
  const result = (truncated: boolean) => ({ matches, truncated, ...(job.skipSecrets ? { skipped } : {}) });
  const deadline = Date.now() + job.budgetMs;
  const pattern = new RegExp(job.source, job.flags);
  for (const { file, lines } of texts((name) => job.skipSecrets && isSecretFile(path.join(root, name)))) {
    if (Date.now() > deadline) return result(true);
    if (!lines) {
      skipped++;
      continue;
    }
    for (let i = 0; i < lines.length; i++) {
      if (i % 200 === 199) beat();
      const line = lines[i]!;
      pattern.lastIndex = 0;
      for (let hit = pattern.exec(line); hit; hit = pattern.exec(line)) {
        if (matches.length >= job.limit) return result(true);
        matches.push({ path: file, line: i + 1, column: hit.index + 1, text: excerpt(line, hit.index) });
        // An empty match would be found again at the same place for ever.
        if (hit[0] === "") pattern.lastIndex++;
      }
    }
  }
  return result(false);
}

function excerpt(line: string, at: number): string {
  if (line.length <= MAX_LINE_SHOWN) return line;
  const from = at < MAX_LINE_SHOWN - 100 ? 0 : at - 100;
  return line.slice(from, from + MAX_LINE_SHOWN);
}

function searchFiles(job: Extract<SearchJob, { type: "files" }>): string[] {
  if (!listed || listed.generation !== job.generation || Date.now() - listed.at > LIST_TTL_MS) {
    const files: string[] = [];
    for (const file of walkFiles(root, forbidden, beat)) {
      beat();
      if (files.push(file) >= MAX_FILES) break;
    }
    listed = { at: Date.now(), generation: job.generation, files };
  }
  return fuzzyRank(job.query, listed.files, job.limit);
}

port.on("message", (job: SearchJob) => {
  let reply: SearchReply;
  try {
    reply = { type: "done", result: job.type === "text" ? searchText(job) : job.type === "replace" ? replaceText(job) : searchFiles(job) };
  } catch (error) {
    reply = { type: "failed", message: error instanceof Error ? error.message : "Search failed." };
  }
  port.postMessage(reply);
});
