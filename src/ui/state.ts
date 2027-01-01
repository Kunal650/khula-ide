/** What the window knows. Panels watch the store; actions in app.ts change it. */
import type {
  AgentMode, GitStatus, ProjectInfo, SessionState, Settings, TranscriptItem,
} from "../shared/protocol.ts";
import type { Connection } from "./lib/rpc.ts";
import { Emitter, Store } from "./lib/store.ts";

export type SideView = "files" | "search" | "git";
export type SessionMeta = Omit<SessionState, "transcript">;

export interface AppState {
  connection: Connection;
  /** False until the core has said whether a project is open. */
  loaded: boolean;
  project: ProjectInfo | null;
  settings: Settings | null;
  git: GitStatus | null;
  gitError: string | null;
  session: SessionMeta | null;
  /** Mode for the next session, before one exists. */
  draftMode: AgentMode;
  /** The outside agent for the next session, or null for Khula's own. */
  draftAgent: string | null;
  /** Requests waiting in sessions other than the open one: session id -> count. */
  waitingElsewhere: Readonly<Record<string, number>>;
  sideView: SideView;
  cursor: { line: number; column: number } | null;
}

export const store = new Store<AppState>({
  connection: { status: "connecting", attempt: 0 },
  loaded: false,
  project: null,
  settings: null,
  git: null,
  gitError: null,
  session: null,
  draftMode: "ask",
  draftAgent: null,
  waitingElsewhere: {},
  sideView: "files",
  cursor: null,
});

/** The open session's transcript, kept out of the store because it changes per token. */
export const transcript: { items: TranscriptItem[]; changed: Emitter<TranscriptItem | "reset"> } = {
  items: [],
  changed: new Emitter(),
};

/** Paths that changed on disk, passed on from the core. */
export const filesChanged = new Emitter<string[]>();
/** The window is connected (again): reload anything that may be out of date. */
export const reconnected = new Emitter<void>();
/** A different project is now open, or none. */
export const projectSwitched = new Emitter<void>();

/** The outside agent of this conversation, or null for Khula's own. */
export const currentAgent = (): string | null => (store.state.session ? store.state.session.agent : store.state.draftAgent);

export const currentMode = (): AgentMode => store.state.session?.mode ?? store.state.draftMode;
