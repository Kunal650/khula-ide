/** Seams between the parts of the core. The agent sees only these. */
import type {
  Diagnostic, EventName, Events, FileContent, FileEntry, Limits, ModelConfig, ProjectInfo, SearchMatch,
} from "../shared/protocol.ts";

import type { PageOptions, WebPage } from "./web/page.ts";

export type Emit = <E extends EventName>(event: E, data: Events[E]) => void;

/** File access confined to the project root. Every method rejects paths that
 *  leave it, also through symlinks, with CoreError("outside-project"). */
export interface Workspace {
  readonly root: string;
  list(path: string): Promise<FileEntry[]>;
  read(path: string): Promise<FileContent>;
  /** Creates parent folders. */
  write(path: string, content: string, baseVersion?: string): Promise<FileContent>;
  create(path: string, type: "file" | "dir"): Promise<FileEntry>;
  rename(from: string, to: string): Promise<FileEntry>;
  delete(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  /** Normalises to the project-relative form with "/", or throws. */
  resolve(path: string): Promise<{ relative: string; absolute: string }>;
  searchText(q: {
    query: string; regex?: boolean; caseSensitive?: boolean; limit?: number;
    /** Leave out files that usually hold passwords or keys. */
    skipSecrets?: boolean;
  }): Promise<{ matches: SearchMatch[]; truncated: boolean; skipped?: number }>;
  /** Fuzzy match on path. An empty query returns the first files. */
  searchFiles(query: string, limit?: number): Promise<string[]>;
}

export interface Secrets {
  /** The key for the server of this model, and for no other. */
  get(model: Pick<ModelConfig, "provider" | "baseUrl">): string | undefined;
  /** All of them, to take them out of text. */
  values(): string[];
}

/** Implemented in src/core/agent/index.ts as `createAgentService(deps)`. */
export interface AgentDeps {
  /** Folder for this user's Khula data, outside any project. */
  dataDir: string;
  emit: Emit;
  secrets: Secrets;
  getModel(): ModelConfig;
  getLimits(): Limits;
  getProject(): ProjectInfo | null;
  getWorkspace(): Workspace | null;
  /** Adds one command pattern to the user's allow rules for the open project. */
  addAllowRule(pattern: string): Promise<void>;
  mcp: McpHub;
  /** Null in untrusted projects, and for files without language support. */
  checkFile(path: string): TypeCheck | null;
  /** Folders with the skills of the person. */
  personalSkills: readonly string[];
  /** Asks only the server of this address, and refuses those of this computer's own network. */
  readPage(url: URL, options: PageOptions): Promise<WebPage>;
  /** How to start the outside agent of this name, or null when the person has none like it. */
  outsideAgent(name: string): { command: string; args: string[]; env: Record<string, string>; secrets: Record<string, string>; missingSecrets: string[] } | null;
  /** Environment for child processes: provider keys and the core token removed. */
  childEnv(): NodeJS.ProcessEnv;
}

/** One file, looked at by its language server for the agent. */
export interface TypeCheck {
  /** Null when there was no answer in time. `written`: this text was just saved. */
  errors(text: string, opts: { signal: AbortSignal; timeoutMs: number; written?: boolean }): Promise<Diagnostic[] | null>;
  end(): void;
}

/** Connections to the user's MCP servers. Implemented in src/core/mcp/index.ts. */
export interface McpHub {
  /** Tools of the servers that are ready now. Empty in untrusted projects. */
  tools(): McpTool[];
  /**
   * Waits a moment for servers that have not finished their first attempt to connect.
   * Resolves to the names of those that still have not. Ends early when `signal` aborts.
   */
  settled(signal: AbortSignal): Promise<string[]>;
  /** Runs a tool that the person or a rule has allowed. The text is capped and untrusted. */
  call(server: string, tool: string, input: unknown, signal: AbortSignal): Promise<{ text: string; isError: boolean }>;
}
export interface McpTool {
  server: string;
  name: string;
  description: string;
  /** JSON Schema of the input, as the server sent it. */
  schema: Record<string, unknown>;
}

type M = import("../shared/protocol.ts").Methods;
type SessionMethod = Extract<keyof M, `session.${string}`>;
/** One handler for each session.* method, plus shutdown. */
export type AgentService = {
  [K in SessionMethod]: (params: M[K][0]) => Promise<M[K][1]>;
} & {
  /** Stops running turns; called when the project changes and on exit. */
  shutdown(): Promise<void>;
  /** Ends the outside agent of this name wherever it runs: the person changed or removed it. */
  outsideAgentChanged(name: string): Promise<void>;
  /** Counts the sessions of all projects that were not used for so many days, and deletes them if asked to. */
  oldSessions(days: number, remove: boolean): Promise<number>;
};
