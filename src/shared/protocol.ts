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
  /** The branch on a remote that this one follows, as of the last fetch. */
  upstream: { name: string; ahead: number; behind: number; gone: boolean } | null;
  files: GitFile[];
  /** Begun, and not finished: usually because files are in conflict. */
  operation: GitOperation | null;
}
export type GitOperation = "merge" | "rebase" | "cherry-pick" | "revert";

export interface GitCommit {
  id: string;
  /** The first line of the message. */
  subject: string;
  author: string;
  at: string;
  /** Branches and tags that point to it, such as "HEAD -> main" and "tag: v1". */
  refs: string[];
}
export interface GitCommitDetail {
  message: string;
  /** Compared with the first parent. `state`: a letter as in GitFile. */
  files: { path: string; state: string }[];
  /** How many more files changed: outside the project folder, or past the limit. */
  others: number;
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
  /**
   * Command patterns: "npm test" is exact, "npm run *" is a prefix. Patterns
   * that start with "mcp:" are about MCP tools only, never about commands:
   * "mcp:server/tool", or "mcp:server/*" for all tools of a server.
   */
  allow: string[];
  deny: string[];
}

export interface Settings {
  /** The model in use. */
  model: ModelConfig;
  /** Every model the person saved, the one in use included. */
  savedModels: ModelConfig[];
  /** Servers, such as "https://api.anthropic.com", that a key is available for. Keys never leave the core. */
  keyedServers: string[];
  /** True when keys are kept in the OS keychain (desktop), false when memory only. */
  keysPersisted: boolean;
  limits: Limits;
  /** Those that the person added. */
  languageServers: LanguageServerConfig[];
  outsideAgents: OutsideAgentInfo[];
}

/** Set by the person, for all projects. null: no limit. */
export interface Limits {
  /** The agent stops and asks when a session has cost this much, and again after each further amount like it. */
  spendUsd: number | null;
  /** Sessions that were not used for this many days are deleted. */
  keepDays: number | null;
}

/** "unknown": the server answered, but not in a way that settles it. */
export interface ModelCheck {
  result: "ok" | "failed" | "unknown";
  message: string;
}

export interface ProjectInfo {
  root: string;
  name: string;
  /** Untrusted projects run in restricted mode: no commands, terminal, Git or auto-edit. */
  trusted: boolean;
  /** Set when the folder holds far more than one project. */
  tooWide: "drive" | "home" | null;
  /** Project instruction file found at the root, if any. */
  instructionsFile: string | null;
  rules: PermissionRules;
  /** The person's own commands for after the agent's edits. Never from the project's files. */
  hooks: EditHook[];
  sandbox: SandboxChoice;
}

/** For the commands of Khula's agent in this project. */
export interface SandboxChoice {
  on: boolean;
  /** Commands in it may use the network. Without effect where it cannot be closed. */
  network: boolean;
}

/** What the sandbox of this system does, apart from keeping commands from changing anything outside the project. */
export interface SandboxStatus {
  /** Why it cannot be used, or null. */
  problem: string | null;
  /** The usual places of keys and passwords cannot be read. */
  hidesSecrets: boolean;
  closesNetwork: boolean;
}

export interface EditHook {
  /** Patterns as in .gitignore, with commas or spaces between them, such as "*.ts, *.tsx". "!" leaves something out. */
  files: string;
  /** A program and its arguments, not a line for a shell. "{file}" stands for the full path. */
  command: string;
}

/** Instructions for a kind of task that the agent can use. */
export interface SkillInfo {
  name: string;
  description: string;
  from: "personal" | "project";
  /** Of its SKILL.md. */
  path: string;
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
  /** Name of the outside agent, if it is not Khula's own. */
  agent?: string;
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
  /** `keepsRunning`: it goes on after the agent's step, until someone stops it or the session is closed. */
  | {
      kind: "command"; command: string; reason: string; keepsRunning?: boolean;
      /** Left out when the sandbox is off. "outside": it is on, and this command would run without it. */
      sandbox?: "outside" | { network: boolean; hidesSecrets: boolean };
    }
  | { kind: "plan"; plan: string }
  /** The session has reached the person's spending limit. Going on allows `limitUsd` more. */
  | { kind: "spending"; spentUsd: number; limitUsd: number }
  /** A file that usually holds passwords or keys. Its content would go to `server`. */
  | { kind: "read"; path: string; reason: "name" | "private-key"; server: string }
  /** A page on the internet, read without cookies. Whatever is in the address reaches its server. */
  | { kind: "web"; url: string; host: string; reason: string }
  | {
      kind: "mcp";
      server: string;
      tool: string;
      /** What the server says about the tool. Untrusted. */
      description: string;
      input: unknown;
    }
  /** An outside agent asks before it does something itself, or how to sign in. All of it is the agent's word. */
  | {
      kind: "agent";
      agent: string;
      about: "action" | "sign-in";
      title: string;
      /** The command, when the agent names one. */
      command?: string;
      changes: { path: string; isNewFile: boolean; hunks: DiffHunk[]; outside: boolean }[];
      /** The command is only the title that the agent gave its step. */
      fromTitle?: boolean;
      /** What else the agent says about it: text, and what it gives its tool as JSON. */
      input: string;
      /** The ways to say yes. The reply names one. */
      options: AgentOption[];
    }
);
export interface AgentOption {
  id: string;
  label: string;
  /** The agent will then not ask again for what is like it. */
  always: boolean;
}

export interface PermissionReply {
  decision: "allow" | "allow-always" | "deny";
  /** Outside agents only, and needed for a yes: the id of the chosen option. */
  option?: string;
  /** Edit only: apply just these hunks. Missing means all of them. */
  acceptedHunks?: number[];
  /** Deny only: what the agent should do instead. */
  feedback?: string;
}

/** What the chat shows. Persisted, and replayed when a session is reopened. */
export type ImageType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";
export interface NewImage {
  type: ImageType;
  /** Base64. */
  data: string;
}
/** A text file from anywhere on the person's computer, as it was when it was attached. */
export interface NewFile {
  name: string;
  text: string;
}
/** An image that belongs to a session. Its content comes from session.image. */
export interface SentImage {
  id: string;
  type: ImageType;
}

export type TranscriptItem =
  | {
      type: "user";
      id: string;
      text: string;
      at: string;
      /** Sent while the agent worked, and not read by it yet. */
      waiting?: boolean;
      images?: SentImage[];
      files?: NewFile[];
    }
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

/** Something the agent started that goes on by itself, such as a development server. */
export interface RunningProcess {
  id: string;
  command: string;
  startedAt: string;
}

export interface SessionState {
  id: string;
  title: string;
  /** Name of the outside agent that works here. null: Khula's own agent. */
  agent: string | null;
  mode: AgentMode;
  running: boolean;
  transcript: TranscriptItem[];
  usage: Usage;
  /** Files the agent changed since the session began, without what was undone. */
  changedFiles: CheckpointFile[];
  /** The latest request that changed files, which can be undone alone. */
  lastChange: {
    request: string;
    files: CheckpointFile[];
    /** Whether there are changes of earlier requests too. */
    earlier: boolean;
  } | null;
  pending: PermissionRequest[];
  processes: RunningProcess[];
}

/** A position in a file. Both count from 1; columns count UTF-16 units, as in Monaco. */
export interface Position {
  line: number;
  column: number;
}
export interface Range {
  start: Position;
  end: Position;
}
export interface Location {
  path: string;
  range: Range;
}

export interface Diagnostic {
  range: Range;
  severity: "error" | "warning" | "info" | "hint";
  message: string;
  source?: string;
  code?: string;
}

export interface CompletionItem {
  label: string;
  /** LSP CompletionItemKind. */
  kind: number;
  detail?: string;
  /** Markdown. Untrusted. */
  documentation?: string;
  insertText: string;
  /** The insert text uses LSP snippet syntax. */
  isSnippet: boolean;
  /** Missing: the word at the cursor. */
  range?: Range;
  sortText?: string;
  filterText?: string;
  /** Further edits in the same file, such as an added import. */
  additionalEdits?: TextEdit[];
}
export interface TextEdit {
  range: Range;
  newText: string;
}
/** One edit of a plan, with the text around it on its line. Long text is cut. */
export interface PlannedEdit extends TextEdit {
  oldText: string;
  lead: string;
  tail: string;
}
export interface FileEdits {
  path: string;
  /** Of the text that the edits fit. */
  version: string;
  edits: PlannedEdit[];
}
export interface SignatureHelp {
  signatures: { label: string; documentation?: string; parameters: { label: string }[] }[];
  activeSignature: number;
  activeParameter: number;
}

/** "typescript" and "python" come with Khula. Any other is the name of a LanguageServerConfig. */
export type LanguageServerId = string;
/** A program on the person's computer that speaks LSP. Runs only in trusted folders. */
export interface LanguageServerConfig {
  name: string;
  /** With the dot, in lowercase. Each belongs to one server only. */
  extensions: string[];
  /** On the PATH, or a full path. */
  command: string;
  args: string[];
}
/**
 * Another coding agent: a program on the person's computer that speaks the
 * Agent Client Protocol (ACP). In the person's own settings; a project cannot
 * add one. Runs only in trusted folders.
 */
export interface OutsideAgentConfig {
  name: string;
  /** On the PATH, or a full path. */
  command: string;
  args: string[];
  /** Environment variables that are no secret, such as settings of the agent. */
  env: Record<string, string>;
  /** Names of the environment variables that hold a secret. */
  secretNames: string[];
}
export interface OutsideAgentInfo {
  config: OutsideAgentConfig;
  /** Secrets that have no value now, for example after a restart in a browser. */
  missingSecrets: string[];
}
/** Text of a file that was in an editor and not saved. */
export interface Draft {
  path: string;
  content: string;
  /** FileContent.version of the file that the text is based on, or "" when there was none. */
  version: string;
  at: string;
}

export interface LanguageServerStatus {
  server: LanguageServerId;
  state: "off" | "starting" | "ready" | "failed";
  message?: string;
}

/** An MCP server in the user's own settings; projects cannot add one. */
export type McpServerConfig = {
  /** Lowercase letters, digits, "-" and "_"; also the prefix of its tools. */
  name: string;
  enabled: boolean;
  /** Names of the environment variables (stdio) or headers (http) that hold a
   *  secret. The values are never sent to a client. */
  secretNames: string[];
} & (
  | { transport: "stdio"; command: string; args: string[] }
  | { transport: "http"; url: string }
);
export interface McpServerState {
  config: McpServerConfig;
  state: "off" | "connecting" | "ready" | "failed";
  message?: string;
  /** "needed": the server asks for a sign-in in the browser. "active": Khula holds one. */
  signIn?: "needed" | "active";
  /** Secrets that have no value now, for example after a restart in a browser. */
  missingSecrets: string[];
  tools: { name: string; description: string }[];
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
  /** Folders opened lately, the newest first. They need not exist any more. */
  /** Makes a small project with a bug to try the agent on, unless it is there already, and opens it. Only a new one is trusted. */
  "project.sample": [Record<string, never>, ProjectInfo];
  "project.recent": [Record<string, never>, string[]];
  "project.forgetRecent": [{ root: string }, string[]];
  "project.trust": [{ trusted: boolean }, ProjectInfo];
  "project.setRules": [PermissionRules, ProjectInfo];

  "project.setHooks": [EditHook[], ProjectInfo];
  "project.sandbox": [Record<string, never>, SandboxStatus];
  /** On Windows this notes access rights on the project's files, which takes a while for a large project. */
  "project.setSandbox": [SandboxChoice, ProjectInfo];
  /** Those of the person, and those of the open project when it is trusted. */
  "project.skills": [Record<string, never>, SkillInfo[]];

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
  /** What replacing would change. Nothing is written before edits.apply. `skipped`: files that cannot be edited safely. */
  "search.replace": [
    { query: string; regex?: boolean; caseSensitive?: boolean; replacement: string },
    { files: FileEdits[]; truncated: boolean; skipped: string[] },
  ];
  /** Changes nothing when one of the files is not as it was in the preview. */
  "edits.apply": [
    { files: { path: string; version: string; edits: TextEdit[] }[] },
    { changed: string[]; failed: { path: string; message: string }[] },
  ];
  "search.files": [{ query: string }, string[]];

  "git.status": [Record<string, never>, GitStatus];
  /** The committed (or staged) text and the current text of one file. */
  "git.diff": [{ path: string; staged: boolean }, { before: string; after: string }];
  "git.stage": [{ paths: string[] }, GitStatus];
  "git.unstage": [{ paths: string[] }, GitStatus];
  "git.commit": [{ message: string }, GitStatus];
  /** Starts a repository in the project folder. */
  "git.init": [Record<string, never>, GitStatus];
  /** Local branches, the last used first. */
  "git.branches": [Record<string, never>, string[]];
  "git.switch": [{ name: string; create: boolean }, GitStatus];
  /** Never forces. A branch that follows nothing is put on the remote and follows it from then on. */
  "git.push": [Record<string, never>, GitStatus];
  /**
   * Fails with "conflict" when both sides have new commits, unless `merge` is
   * set. Then it merges them, which can end with files in conflict.
   */
  "git.pull": [{ merge?: boolean }, GitStatus];
  /** The newest first, 50 at a time. `path`: only commits that changed it. */
  "git.log": [{ path?: string; skip?: number }, { commits: GitCommit[]; more: boolean }];
  "git.show": [{ id: string }, GitCommitDetail];
  /** A file before and after one commit. */
  "git.commitDiff": [{ id: string; path: string }, { before: string; after: string }];
  /** Settles a file in conflict with one side as a whole, even when that side deleted it. */
  "git.take": [{ path: string; side: "current" | "incoming" }, GitStatus];
  /** Finishes the operation, or goes on to its next conflict. Refused while files are in conflict. */
  "git.continue": [Record<string, never>, GitStatus];
  /** Back to how it was before the operation began. */
  "git.abort": [Record<string, never>, GitStatus];
  /** Puts files back to what is staged or committed, and deletes new ones. It cannot be undone. */
  "git.discard": [{ paths: string[] }, GitStatus];

  "terminal.create": [{ cols: number; rows: number }, { id: string }];
  "terminal.write": [{ id: string; data: string }, null];
  "terminal.resize": [{ id: string; cols: number; rows: number }, null];
  "terminal.close": [{ id: string }, null];

  /**
   * Language support. Fails with "untrusted" in restricted mode. An open
   * document belongs to the client that opened it. Files without a language
   * server are accepted and give empty answers.
   */
  "lsp.open": [{ path: string; content: string }, null];
  "lsp.change": [{ path: string; content: string }, null];
  "lsp.close": [{ path: string }, null];
  "lsp.completion": [{ path: string; position: Position; trigger?: string }, { items: CompletionItem[]; incomplete: boolean }];
  "lsp.hover": [{ path: string; position: Position }, { markdown: string; range?: Range } | null];
  "lsp.definition": [{ path: string; position: Position }, Location[]];
  "lsp.references": [{ path: string; position: Position }, Location[]];
  "lsp.signature": [{ path: string; position: Position }, SignatureHelp | null];
  /** Where a new name would go. Nothing is written before edits.apply. */
  "lsp.rename": [{ path: string; position: Position; newName: string }, { files: FileEdits[] }];
  /** With the project's own formatter, or else its language server. Null when there is neither. */
  "lsp.format": [{ path: string; content: string; tabSize: number; insertSpaces: boolean }, { content: string; by: string } | null];
  "lsp.status": [Record<string, never>, LanguageServerStatus[]];

  "mcp.list": [Record<string, never>, McpServerState[]];
  /** Adds or replaces the server of that name. Secrets left out keep their value. */
  "mcp.save": [{ config: McpServerConfig; secrets?: Record<string, string> }, McpServerState[]];
  "mcp.remove": [{ name: string }, McpServerState[]];
  "mcp.reconnect": [{ name: string }, McpServerState[]];
  /** Gives the page to open in a browser. The server chose it: show `host` first. mcp.changed tells how it ended. */
  "mcp.signIn": [{ name: string }, { url: string; host: string }];
  "mcp.signOut": [{ name: string }, McpServerState[]];

  /** Keeps text that is not saved yet, outside the project. Does nothing for files that usually hold passwords or keys. */
  "draft.save": [{ path: string; content: string; version: string }, null];
  "draft.drop": [{ path: string }, null];
  "draft.list": [Record<string, never>, Draft[]];

  /** What the window remembers between starts, such as its layout. Only for convenience: nothing here grants anything. */
  "window.load": [Record<string, never>, Record<string, unknown>];
  /** null forgets the key. */
  "window.save": [{ key: string; value: unknown }, null];

  "settings.get": [Record<string, never>, Settings];
  /** Uses this model from the next request on, and saves it. */
  "settings.setModel": [ModelConfig, Settings];
  /** Not for the model in use. */
  "settings.forgetModel": [ModelConfig, Settings];
  /** Asks the server, with the stored key, whether this model can be used. Sends nothing else. */
  "settings.checkModel": [ModelConfig, ModelCheck];
  /** Asks the model server, with the stored key, which models it has. */
  "settings.models": [{ provider: ProviderId; baseUrl?: string }, string[]];
  /** Deletes sessions at once when `keepDays` asks for it. */
  "settings.setLimits": [Limits, Settings];
  /** Replaces the whole list. Servers that changed start again when a file of theirs opens. */
  "settings.setLanguageServers": [LanguageServerConfig[], Settings];
  /** Adds or replaces the outside agent of that name. Secrets left out keep their value while the command stays the same. */
  "settings.saveAgent": [{ config: OutsideAgentConfig; secrets?: Record<string, string> }, Settings];
  /** Also ends it where it is at work. Its sessions stay and can be read. */
  "settings.removeAgent": [{ name: string }, Settings];
  /** How many sessions, of all projects, such a `keepDays` would delete now. */
  "settings.countOld": [{ days: number }, { count: number }];
  /** The key is for the server at this address only. An empty key removes the stored one. */
  "settings.setKey": [{ provider: ProviderId; baseUrl?: string; key: string }, Settings];

  "session.list": [{ query?: string }, SessionSummary[]];
  /** `agent`: the name of an outside agent. Without it, Khula's own agent works in the session. */
  "session.create": [{ agent?: string }, SessionState];
  "session.open": [{ id: string }, SessionState];
  "session.delete": [{ id: string }, null];
  "session.setMode": [{ id: string; mode: AgentMode }, null];
  /** Returns at once; progress arrives as events. While the agent works, it reads the message before its next step. */
  /** The text may be empty when something is attached. */
  "session.send": [{ id: string; text: string; images?: NewImage[]; files?: NewFile[] }, null];
  "session.image": [{ id: string; image: string }, NewImage];
  /** Ends the turn. Processes that keep running are not part of it. */
  "session.stop": [{ id: string }, null];
  "session.stopProcess": [{ id: string; process: string }, null];
  "session.reply": [{ id: string; requestId: string; reply: PermissionReply }, null];
  /** Restores the files in lastChange, or all of changedFiles. Command side effects are not undone. */
  "session.undo": [{ id: string; scope: "last" | "all" }, { restored: string[] }];
  "session.activity": [{ id: string }, ActivityEntry[]];
}

export type Method = keyof Methods;

// -------------------------------------------------------------------- events

export interface Events {
  "fs.changed": { paths: string[] };
  /** Replaces all diagnostics of the file. Also sent for files that are not open. */
  "lsp.diagnostics": { path: string; items: Diagnostic[] };
  "lsp.status": LanguageServerStatus;
  "mcp.changed": McpServerState[];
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
