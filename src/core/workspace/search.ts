import { Worker } from "node:worker_threads";
import { CoreError, type SearchMatch, type TextEdit } from "../../shared/protocol.ts";

export interface SearchWorkerData {
  root: string;
  forbidden: readonly string[];
}
export type SearchJob =
  | { type: "text"; source: string; flags: string; limit: number; budgetMs: number; skipSecrets: boolean }
  | { type: "replace"; source: string; flags: string; replacement: string; template: boolean; limit: number; budgetMs: number }
  | { type: "files"; query: string; limit: number; generation: number };
export type SearchReply =
  | { type: "alive" }
  | { type: "done"; result: unknown }
  | { type: "failed"; message: string };

/** No sign of life for this long means that one regular expression is stuck. */
const STALL_MS = 2_500;
/** A search of a huge project returns what it has after this long. */
const TEXT_BUDGET_MS = 15_000;
const DEFAULT_LIMIT = 1_000;
const MAX_LIMIT = 10_000;
/** More than a person looks through at once. */
const MAX_REPLACED = 2_000;

// The build puts the bundled worker next to main.js under the same name.
const workerUrl = new URL(
  import.meta.url.endsWith(".ts") ? "./search-worker.ts" : "./search-worker.js",
  import.meta.url,
);

/** One worker that does one job at a time, and is replaced when it gets stuck. */
class Lane {
  readonly #data: SearchWorkerData;
  #worker: Worker | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  #cancel: ((error: CoreError) => void) | null = null;
  #closed = false;

  constructor(data: SearchWorkerData) {
    this.#data = data;
  }

  run<T>(job: SearchJob): Promise<T> {
    const result = this.#queue.then(() => this.#execute(job) as Promise<T>);
    this.#queue = result.catch(() => {});
    return result;
  }

  close(): void {
    this.#closed = true;
    if (this.#cancel) this.#cancel(closedError());
    else this.#discard();
  }

  #discard(): void {
    void this.#worker?.terminate();
    this.#worker = null;
  }

  #start(): Worker {
    // The search needs nothing from the environment, which may hold keys.
    const worker = new Worker(workerUrl, { workerData: this.#data, env: {} });
    const lost = () => {
      if (this.#worker !== worker) return; // Stopped on purpose.
      this.#worker = null;
      this.#cancel?.(new CoreError("failed", "The search stopped unexpectedly."));
    };
    worker.on("error", lost);
    worker.on("exit", lost);
    return worker;
  }

  #execute(job: SearchJob): Promise<unknown> {
    if (this.#closed) return Promise.reject(closedError());
    const worker = (this.#worker ??= this.#start());
    worker.ref();
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout;
      const finish = () => {
        clearTimeout(timer);
        this.#cancel = null;
        worker.off("message", onMessage);
      };
      const abort = (error: CoreError) => {
        finish();
        this.#discard();
        reject(error);
      };
      const expectLifeWithin = (ms: number) => {
        clearTimeout(timer);
        timer = setTimeout(
          () => abort(new CoreError("bad-request", "The search was stopped because this pattern takes too long. Try a simpler one.")),
          ms,
        );
      };
      const onMessage = (reply: SearchReply) => {
        if (reply.type === "alive") return expectLifeWithin(STALL_MS);
        finish();
        worker.unref(); // An idle worker must not keep the process alive.
        if (reply.type === "done") resolve(reply.result);
        else reject(new CoreError("failed", reply.message));
      };
      this.#cancel = abort;
      expectLifeWithin(STALL_MS * 2); // The thread may still have to start.
      worker.on("message", onMessage);
      worker.postMessage(job);
    });
  }
}

function closedError(): CoreError {
  return new CoreError("failed", "The project was closed.");
}

export class Searcher {
  // Two lanes, so that a slow text search does not hold up opening a file.
  readonly #text: Lane;
  readonly #files: Lane;
  #generation = 0;

  constructor(data: SearchWorkerData) {
    this.#text = new Lane(data);
    this.#files = new Lane(data);
  }

  /** Files were added or removed: forget the cached list. */
  invalidate(): void {
    this.#generation++;
  }

  async text(q: { query: string; regex?: boolean; caseSensitive?: boolean; limit?: number; skipSecrets?: boolean }):
    Promise<{ matches: SearchMatch[]; truncated: boolean; skipped?: number }> {
    if (q.query === "") return { matches: [], truncated: false };
    const { source, flags } = patternOf(q);
    return this.#text.run({
      type: "text", source, flags, limit: clampLimit(q.limit, DEFAULT_LIMIT), budgetMs: TEXT_BUDGET_MS, skipSecrets: q.skipSecrets ?? false,
    });
  }

  /** With a regular expression, $1, $<name>, $& and \n work in the replacement. */
  async replace(q: { query: string; regex?: boolean; caseSensitive?: boolean }, replacement: string):
    Promise<{ edits: (TextEdit & { path: string })[]; truncated: boolean }> {
    if (q.query === "") return { edits: [], truncated: false };
    const { source, flags } = patternOf(q);
    return this.#text.run({
      type: "replace", source, flags, replacement, template: q.regex ?? false, limit: MAX_REPLACED, budgetMs: TEXT_BUDGET_MS,
    });
  }

  async files(query: string, limit?: number): Promise<string[]> {
    return this.#files.run({ type: "files", query, limit: clampLimit(limit, 100), generation: this.#generation });
  }

  close(): void {
    this.#text.close();
    this.#files.close();
  }
}

function patternOf(q: { query: string; regex?: boolean; caseSensitive?: boolean }): { source: string; flags: string } {
  const source = q.regex ? q.query : q.query.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  const flags = q.caseSensitive ? "g" : "gi";
  try {
    new RegExp(source, flags);
  } catch (error) {
    throw new CoreError("bad-request", error instanceof Error ? error.message : "Invalid regular expression.");
  }
  return { source, flags };
}

function clampLimit(limit: number | undefined, fallback: number): number {
  return Math.min(Math.max(1, Math.floor(limit ?? fallback)), MAX_LIMIT);
}
