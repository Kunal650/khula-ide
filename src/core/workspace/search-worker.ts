/**
 * Runs in a worker thread. The user's pattern and the project's .gitignore are
 * both able to send a regular expression into exponential backtracking, and only
 * a separate thread can be stopped when that happens. So the code here is
 * synchronous and just reports a sign of life between steps.
 */
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import type { SearchMatch } from "../../shared/protocol.ts";
import { fuzzyRank } from "./fuzzy.ts";
import { isSecretFile } from "./secret-files.ts";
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

function searchText(job: Extract<SearchJob, { type: "text" }>): { matches: SearchMatch[]; truncated: boolean; skipped?: number } {
  const matches: SearchMatch[] = [];
  let skipped = 0;
  const result = (truncated: boolean) => ({ matches, truncated, ...(job.skipSecrets ? { skipped } : {}) });
  const deadline = Date.now() + job.budgetMs;
  const pattern = new RegExp(job.source, job.flags);
  for (const file of walkFiles(root, forbidden, beat)) {
    if (Date.now() > deadline) return result(true);
    beat();
    if (job.skipSecrets && isSecretFile(path.join(root, file))) {
      skipped++;
      continue;
    }
    const bytes = readRegular(path.join(root, file), MAX_FILE_BYTES);
    if (!bytes || bytes.includes(0)) continue;
    const lines = bytes.toString("utf8").replace(/^\uFEFF/, "").split(/\r\n|\n|\r/);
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
    reply = { type: "done", result: job.type === "text" ? searchText(job) : searchFiles(job) };
  } catch (error) {
    reply = { type: "failed", message: error instanceof Error ? error.message : "Search failed." };
  }
  port.postMessage(reply);
});
