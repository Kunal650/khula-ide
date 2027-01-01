/** Sessions on disk: <dataDir>/sessions/<project-hash>/<id>/ */
import { createHash, randomBytes } from "node:crypto";
import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  CoreError,
  type ActivityEntry, type AgentMode, type CheckpointFile, type SessionSummary, type TranscriptItem, type Usage,
} from "../../shared/protocol.ts";
import { whileInUse } from "../workspace/atomic.ts";
import type { Message, ToolResult } from "../providers/types.ts";
import type { OutsideData } from "./outside.ts";

/** A file as it was before one request changed it. */
export interface Checkpoint extends CheckpointFile {
  /** Id of the person's message; missing in sessions from before version 0.3. */
  turn?: string;
  /** Name of the copy of the original under checkpoints/; null if created. */
  copy: string | null;
}

export interface SessionData {
  version: 1;
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  mode: AgentMode;
  transcript: TranscriptItem[];
  usage: Usage;
  checkpoints: Checkpoint[];

  /** What the model is sent. Only ever appended to, or replaced by a summary. */
  history: Message[];
  /** Results of the current turn's tool calls, until all of them are there. */
  results: ToolResult[];
  /** Things to tell the model in the next user message. */
  notes: string[];
  /** The mode and trust the model was last told about. */
  toldMode: string;
  lastRequest: string;
  /** Id of the message that began the current turn. */
  turn: string;
  /** Size of the last request in tokens, 0 when not known. */
  lastInputTokens: number;
  /** Size of the first request after a summary; shortening below it is no use. */
  floorTokens: number;
  /** Whether propose_plan is among the tools offered. */
  offersPlan: boolean;
  /** The model server that refused images: it gets words in their place. */
  noImagesAt: string;
  /** Raised to stop sending vendor content the vendor no longer accepts. */
  rawEpoch: number;
  /** The person agreed to spend up to this much, in US dollars. */
  spendingAllowed: number;

  /** Set when an outside agent works here in place of Khula's own. */
  outside: OutsideData | null;

  /** For the activity log: what the current model server has been sent. */
  endpoint: string;
  filesInHistory: string[];
  newFiles: string[];
  newCommands: string[];
}

const ID = /^[0-9]{14}-[0-9a-f]{12}$/;

export function newId(): string {
  const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
  return `${stamp}-${randomBytes(6).toString("hex")}`;
}

/** `outside`: the name of an outside agent. */
export function newSession(outside?: string): SessionData {
  const now = new Date().toISOString();
  return {
    version: 1,
    id: newId(),
    title: "New session",
    createdAt: now,
    updatedAt: now,
    mode: "ask",
    transcript: [],
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedCostUsd: outside ? null : 0 },
    checkpoints: [],
    history: [],
    results: [],
    notes: [],
    toldMode: "",
    lastRequest: "",
    turn: "",
    lastInputTokens: 0,
    floorTokens: 0,
    offersPlan: false,
    noImagesAt: "",
    rawEpoch: 0,
    spendingAllowed: 0,
    outside: outside ? { name: outside, session: "", sent: 0, costBefore: 0, cost: 0 } : null,
    endpoint: "",
    filesInHistory: [],
    newFiles: [],
    newCommands: [],
  };
}

/** Throws unless the id is one Khula made, so it is safe in a path. */
export function sessionDir(dataDir: string, projectRoot: string, id: string): string {
  if (typeof id !== "string" || !ID.test(id)) throw new CoreError("bad-request", "Not a valid session id.");
  return path.join(projectDir(dataDir, projectRoot), id);
}

function projectDir(dataDir: string, projectRoot: string): string {
  const hash = createHash("sha256").update(projectRoot).digest("hex").slice(0, 16);
  return path.join(dataDir, "sessions", hash);
}

/** Readers see the old file or the new one, never half of one. */
export async function writeAtomic(file: string, content: string | Uint8Array): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temp, content, { mode: 0o600, flush: true });
    await whileInUse(() => rename(temp, file));
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export async function loadSession(dir: string): Promise<SessionData> {
  let text: string;
  try {
    text = await readFile(path.join(dir, "session.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new CoreError("not-found", "This session does not exist.");
    }
    throw error;
  }
  try {
    return repair({ ...newSession(), ...(JSON.parse(text) as SessionData) });
  } catch {
    throw new CoreError("failed", "This session's file is damaged and cannot be opened.");
  }
}

const INTERRUPTED = "Interrupted: Khula closed before this finished. It may have been partly done.";

/** Closes what a crash left open. */
function repair(data: SessionData): SessionData {
  for (const item of data.transcript) {
    if (item.type === "tool" && item.status === "running") {
      item.status = "error";
      item.output ||= INTERRUPTED;
    }
  }
  closeToolCalls(data, INTERRUPTED);
  return data;
}

/** Gives every open tool call an answer; vendors reject a history without. */
export function closeToolCalls(data: SessionData, reason: string): void {
  const last = data.history.at(-1);
  if (last?.role === "assistant" && last.toolCalls.length > 0) {
    const parts = last.toolCalls.map((call): ToolResult =>
      data.results.find((r) => r.callId === call.id) ??
      { type: "tool-result", callId: call.id, output: reason, isError: true });
    data.history.push({ role: "user", parts });
  }
  data.results = [];
}

export async function listSessions(
  dataDir: string, projectRoot: string, query: string | undefined,
): Promise<SessionSummary[]> {
  const dir = projectDir(dataDir, projectRoot);
  const names = await readdir(dir).catch(() => [] as string[]);
  const words = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const found: SessionSummary[] = [];
  for (const name of names.filter((n) => ID.test(n))) {
    let data: SessionData;
    try {
      data = JSON.parse(await readFile(path.join(dir, name, "session.json"), "utf8")) as SessionData;
      if (words.length > 0) {
        const text = searchableText(data);
        if (!words.every((word) => text.includes(word))) continue;
      }
    } catch {
      continue; // deleted meanwhile, or damaged
    }
    found.push({ id: name, title: data.title, ...(data.outside && { agent: data.outside.name }), createdAt: data.createdAt, updatedAt: data.updatedAt });
  }
  return found.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
}

/** Folders of the sessions of all projects that were last saved so many days ago. */
export async function findOldSessions(dataDir: string, days: number): Promise<string[]> {
  const before = Date.now() - days * 86_400_000;
  const root = path.join(dataDir, "sessions");
  const folders = async (dir: string, name: RegExp): Promise<string[]> =>
    (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory() && name.test(entry.name)).map((entry) => path.join(dir, entry.name));
  const found: string[] = [];
  for (const project of await folders(root, /^[0-9a-f]{16}$/)) {
    for (const dir of await folders(project, ID)) {
      // Each save writes this file anew, so its date is that of the last use.
      const saved = await stat(path.join(dir, "session.json")).catch(() => null);
      if (saved && saved.mtimeMs < before) found.push(dir);
    }
  }
  return found;
}

function searchableText(data: SessionData): string {
  const parts = data.transcript.map((item) =>
    item.type === "tool" ? `${item.title}\n${item.output}` : item.type === "user" ? [item.text, ...(item.files ?? []).map((file) => file.name)].join("\n") : item.text);
  return [data.title, ...parts].join("\n").toLowerCase();
}

/** The public record of a session: one JSON object per line, only appended. */
export class ActivityLog {
  readonly #file: string;
  #queue: Promise<void> = Promise.resolve();
  #checked = false;

  constructor(dir: string) {
    this.#file = path.join(dir, "activity.jsonl");
  }

  append(entry: ActivityEntry): Promise<void> {
    const write = this.#queue.then(async () => {
      let line = `${JSON.stringify(entry)}\n`;
      if (!this.#checked) {
        await mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
        // A crash can leave half a line; do not glue the next entry to it.
        if (await endsMidLine(this.#file)) line = `\n${line}`;
        this.#checked = true;
      }
      await appendFile(this.#file, line, { mode: 0o600 });
    });
    this.#queue = write.catch(() => {});
    return write;
  }

  async read(): Promise<ActivityEntry[]> {
    await this.#queue;
    const text = await readFile(this.#file, "utf8").catch(() => "");
    return text.split("\n").flatMap((line) => {
      try {
        return line ? [JSON.parse(line) as ActivityEntry] : [];
      } catch {
        return [];
      }
    });
  }
}

async function endsMidLine(file: string): Promise<boolean> {
  const handle = await open(file, "r").catch(() => null);
  if (!handle) return false;
  try {
    const { size } = await handle.stat();
    if (size === 0) return false;
    const { buffer } = await handle.read(Buffer.alloc(1), 0, 1, size - 1);
    return buffer[0] !== 0x0a;
  } finally {
    await handle.close();
  }
}
