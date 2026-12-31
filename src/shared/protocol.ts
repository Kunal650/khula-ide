/**
 * The contract between the core process and any client (the window today, a
 * command-line client later). Messages are JSON over one WebSocket.
 *
 * Paths in this file are always relative to the open project and use "/".
 */

export const APP_NAME = "Khula";
export const APP_ID = "khula";

// ---------------------------------------------------------------- data types

export interface FileEntry {
  name: string;
  path: string;
  type: "file" | "dir";
}

export interface FileContent {
  path: string;
  content: string;
  /** Hash of the content on disk. Send it back on save to detect conflicts. */
  version: string;
}

export interface SearchMatch {
  path: string;
  /** 1-based. */
  line: number;
  /** 1-based. */
  column: number;
  text: string;
}

export interface GitFile {
  path: string;
  /** Porcelain v1 status letters. " " means unchanged on that side. */
  index: string;
  worktree: string;
}

export interface GitStatus {
  isRepo: boolean;
  branch: string | null;
  files: GitFile[];
}

/**
 * ask:       every edit and command needs approval (default)
 * plan:      read-only until the user approves a plan
 * auto-edit: edits inside the project apply at once, commands still ask
 */
export type AgentMode = "ask" | "plan" | "auto-edit";

export type ProviderId = "anthropic" | "openai-compatible";

export interface ModelConfig {
  provider: ProviderId;
  model: string;
  /** Only for openai-compatible, e.g. http://localhost:11434/v1 for Ollama. */
  baseUrl?: string;
  /** Input tokens at which the session is summarised. */
  contextLimit?: number;
}

export interface PermissionRules {
  /** Command patterns. "npm test" is exact, "npm run *" is a prefix. */
  allow: string[];
  deny: string[];
}

export interface Settings {
  model: ModelConfig;
  /** Whether a key is available for each provider. Keys never leave the core. */
  hasKey: Record<ProviderId, boolean>;
  /** True when keys are kept in the OS keychain (desktop), false when memory only. */
  keysPersisted: boolean;
}

export interface ProjectInfo {
  root: string;
  name: string;
  /** Untrusted projects run in restricted mode: no commands, terminal, Git or auto-edit. */
  trusted: boolean;
  /** Project instruction file found at the root, if any. */
  instructionsFile: string | null;
  rules: PermissionRules;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** null when the price of the model is not known. */
  estimatedCostUsd: number | null;
}

export interface SessionSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface DiffHunk {
  /** Position in the hunks array; used in PermissionReply.acceptedHunks. */
  index: number;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Lines prefixed with " ", "+", "-" or "\\". */
  lines: string[];
}

export type PermissionRequest = { id: string; sessionId: string } & (
  | {
      kind: "edit";
      path: string;
      isNewFile: boolean;
      before: string;
      after: string;
      hunks: DiffHunk[];
    }
  | { kind: "command"; command: string; reason: string }
  | { kind: "plan"; plan: string }
);

export interface PermissionReply {
  decision: "allow" | "allow-always" | "deny";
  /** Edit only: apply just these hunks. Missing means all of them. */
  acceptedHunks?: number[];
  /** Deny only: what the agent should do instead. */
  feedback?: string;
}

/** What the chat shows. Persisted, and replayed when a session is reopened. */
export type TranscriptItem =
  | { type: "user"; id: string; text: string; at: string }
  | { type: "assistant"; id: string; text: string; at: string }
  | {
      type: "tool";
      id: string;
      name: string;
      /** One line for people, e.g. "Read src/app.ts". */
      title: string;
      input: unknown;
      status: "running" | "done" | "error" | "denied";
      output: string;
      at: string;
    }
  | { type: "notice"; id: string; level: "info" | "error"; text: string; at: string };

export interface CheckpointFile {
  path: string;
  /** The file did not exist before the agent touched it. */
  created: boolean;
}

export interface SessionState {
  id: string;
  title: string;
  mode: AgentMode;
  running: boolean;
  transcript: TranscriptItem[];
  usage: Usage;
  /** Files the agent changed since the session began, or since the last undo. */
  changedFiles: CheckpointFile[];
  pending: PermissionRequest[];
}

/** One entry of the public activity log: everything sent out or changed. */
export interface ActivityEntry {
  at: string;
  sessionId: string;
  kind: "model-request" | "model-response" | "tool" | "permission" | "undo" | "error";
  summary: string;
  detail: unknown;
}

// ------------------------------------------------------------------- methods

/** Request/response calls: method name -> [params, result]. */
export interface Methods {
  "project.get": [Record<string, never>, ProjectInfo | null];
  "project.open": [{ root: string }, ProjectInfo];
  "project.trust": [{ trusted: boolean }, ProjectInfo];
  "project.setRules": [PermissionRules, ProjectInfo];

  "fs.list": [{ path: string }, FileEntry[]];
  "fs.read": [{ path: string }, FileContent];
  /** Fails with code "conflict" when baseVersion no longer matches the disk. */
  "fs.write": [{ path: string; content: string; baseVersion?: string }, FileContent];
  "fs.create": [{ path: string; type: "file" | "dir" }, FileEntry];
  "fs.rename": [{ from: string; to: string }, FileEntry];
  "fs.delete": [{ path: string }, null];

  "search.text": [
    { query: string; regex?: boolean; caseSensitive?: boolean },
    { matches: SearchMatch[]; truncated: boolean },
  ];
  "search.files": [{ query: string }, string[]];

  "git.status": [Record<string, never>, GitStatus];
  /** The committed (or staged) text and the current text of one file. */
  "git.diff": [{ path: string; staged: boolean }, { before: string; after: string }];
  "git.stage": [{ paths: string[] }, GitStatus];
  "git.unstage": [{ paths: string[] }, GitStatus];
  "git.commit": [{ message: string }, GitStatus];

  "terminal.create": [{ cols: number; rows: number }, { id: string }];
  "terminal.write": [{ id: string; data: string }, null];
  "terminal.resize": [{ id: string; cols: number; rows: number }, null];
  "terminal.close": [{ id: string }, null];

  "settings.get": [Record<string, never>, Settings];
  "settings.setModel": [ModelConfig, Settings];
  /** An empty key removes the stored one. */
  "settings.setKey": [{ provider: ProviderId; key: string }, Settings];

  "session.list": [{ query?: string }, SessionSummary[]];
  "session.create": [Record<string, never>, SessionState];
  "session.open": [{ id: string }, SessionState];
  "session.delete": [{ id: string }, null];
  "session.setMode": [{ id: string; mode: AgentMode }, null];
  /** Returns at once; progress arrives as events. */
  "session.send": [{ id: string; text: string }, null];
  "session.stop": [{ id: string }, null];
  "session.reply": [{ id: string; requestId: string; reply: PermissionReply }, null];
  /** Restores every file in changedFiles. Command side effects are not undone. */
  "session.undo": [{ id: string }, { restored: string[] }];
  "session.activity": [{ id: string }, ActivityEntry[]];
}

export type Method = keyof Methods;

// -------------------------------------------------------------------- events

export interface Events {
  "fs.changed": { paths: string[] };
  "terminal.data": { id: string; data: string };
  "terminal.exit": { id: string; code: number };
  /** Text to add to the assistant item; creates the item when it is new. */
  "session.delta": { sessionId: string; itemId: string; text: string };
  /** Adds the item, or replaces the one with the same id. */
  "session.item": { sessionId: string; item: TranscriptItem };
  /** Everything in the state except the transcript. */
  "session.status": { sessionId: string } & Omit<SessionState, "id" | "transcript">;
}

export type EventName = keyof Events;

// ------------------------------------------------------------------- framing

export type ErrorCode =
  | "bad-request"
  | "not-found"
  | "no-project"
  | "outside-project"
  | "untrusted"
  | "conflict"
  | "busy"
  | "failed";

export interface RequestFrame {
  id: number;
  method: Method;
  params: unknown;
}
export type ResponseFrame =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: { code: ErrorCode; message: string } };
export interface EventFrame {
  event: EventName;
  data: unknown;
}

export class CoreError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "CoreError";
    this.code = code;
  }
}
