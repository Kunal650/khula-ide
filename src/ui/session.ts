/** The open agent session: loads it, applies core events, sends the person's actions. */
import type { AgentMode, NewFile, NewImage, PermissionReply, SessionState, TranscriptItem } from "../shared/protocol.ts";
import { errorCode, rpc } from "./lib/rpc.ts";
import { notify } from "./lib/notify.ts";
import { load, save } from "./lib/storage.ts";
import { announce, announceUrgent } from "./parts/announce.ts";
import { attempt, toast, toastError } from "./parts/toast.ts";
import { currentAgent, currentMode, store, transcript } from "./state.ts";

const rememberKey = (): string => `session:${store.state.project?.root ?? ""}`;

function show(state: SessionState | null): void {
  spoken.clear();
  if (state) {
    const { transcript: items, ...meta } = state;
    transcript.items = items;
    for (const item of items) spoken.add(item.id);
    const { [state.id]: _, ...elsewhere } = store.state.waitingElsewhere;
    store.set({ session: meta, waitingElsewhere: elsewhere });
  } else {
    transcript.items = [];
    store.set({ session: null });
  }
  save(rememberKey(), state?.id ?? null);
  transcript.changed.emit("reset");
}

/** Reopens the session this project had last, if it still exists. */
export async function restoreSession(): Promise<void> {
  const id = store.state.session?.id ?? load<string | null>(rememberKey(), null);
  if (!id || !store.state.project) return show(null);
  try {
    show(await rpc.call("session.open", { id }));
  } catch (error) {
    if (errorCode(error) === "not-found") show(null);
    else toastError(error);
  }
}

export async function openSession(id: string): Promise<boolean> {
  const state = await attempt(() => rpc.call("session.open", { id }));
  if (state) show(state);
  return Boolean(state);
}

export function clearSession(): void {
  store.set({ waitingElsewhere: {}, draftAgent: null });
  transcript.items = [];
  store.set({ session: null });
  transcript.changed.emit("reset");
}

/** Shows an empty chat. The session itself is made when the first message is sent. */
export function newSession(agent = currentAgent()): void {
  const mode = currentMode();
  store.set({ draftMode: agent !== null && mode === "plan" ? "ask" : mode, draftAgent: agent });
  show(null);
}

export async function deleteSession(id: string): Promise<boolean> {
  try { await rpc.call("session.delete", { id }); } catch (error) { toastError(error); return false; }
  if (store.state.session?.id === id) show(null);
  return true;
}

export async function setMode(mode: AgentMode): Promise<void> {
  const { session } = store.state;
  store.set({ draftMode: mode });
  if (!session) return;
  const before = session.mode;
  store.set({ session: { ...session, mode } });
  try {
    await rpc.call("session.setMode", { id: session.id, mode });
  } catch (error) {
    const now = store.state.session;
    if (now?.id === session.id) store.set({ session: { ...now, mode: before }, draftMode: before });
    toastError(error);
  }
}

/** The last change of trust. The agent would refuse commands until the core has saved it. */
export const trustChange: { saved: Promise<unknown> } = { saved: Promise.resolve() };

export async function stopProcess(process: string): Promise<void> {
  const id = store.state.session?.id;
  if (id) await attempt(() => rpc.call("session.stopProcess", { id, process }));
}

/** Returns false when the message was not accepted, so the composer keeps the text. */
export async function send(text: string, images: NewImage[] = [], files: NewFile[] = []): Promise<boolean> {
  await trustChange.saved;
  try {
    let id = store.state.session?.id;
    if (!id) {
      const mode = store.state.draftMode;
      const agent = store.state.draftAgent;
      const created = await rpc.call("session.create", agent === null ? {} : { agent });
      id = created.id;
      if (mode !== created.mode) {
        await rpc.call("session.setMode", { id, mode });
        created.mode = mode;
      }
      show(created);
    }
    await rpc.call("session.send", { id, text, ...(images.length > 0 && { images }), ...(files.length > 0 && { files }) });
    return true;
  } catch (error) {
    toastError(error);
    return false;
  }
}

export async function stop(): Promise<void> {
  const { session } = store.state;
  if (session) await attempt(() => rpc.call("session.stop", { id: session.id }));
}

export async function reply(requestId: string, answer: PermissionReply): Promise<boolean> {
  const { session } = store.state;
  if (!session) return false;
  try {
    await rpc.call("session.reply", { id: session.id, requestId, reply: answer });
    return true;
  } catch (error) {
    toastError(error);
    return false;
  }
}

export async function undo(scope: "last" | "all"): Promise<void> {
  const { session } = store.state;
  if (!session) return;
  const result = await attempt(() => rpc.call("session.undo", { id: session.id, scope }));
  if (result) toast(result.restored.length === 1 ? "Restored 1 file." : `Restored ${result.restored.length} files.`);
}

// ------------------------------------------------------------------- events

/** Items already read out, or already there when the session was opened. */
const spoken = new Set<string>();

/** Reads out finished agent messages. A message is finished once something follows it. */
function speakFinished(runEnded: boolean): void {
  const items = transcript.items;
  items.forEach((item, i) => {
    if (item.type !== "assistant" || spoken.has(item.id) || !item.text.trim()) return;
    if (i === items.length - 1 && !runEnded) return;
    spoken.add(item.id);
    const text = item.text.trim();
    announce(`Agent: ${text.length > 600 ? `${text.slice(0, 600)}… Message continues in the transcript.` : text}`);
  });
}

function put(item: TranscriptItem): void {
  const at = transcript.items.findIndex((other) => other.id === item.id);
  if (at < 0) transcript.items.push(item);
  else transcript.items[at] = item;
  transcript.changed.emit(item);
  if (item.type === "notice" && item.level === "error") announceUrgent(item.text);
  speakFinished(!store.state.session?.running);
}

const REQUEST_NAMES = { edit: "a file change", command: "a command", plan: "a plan", mcp: "the use of an MCP tool", read: "a file that may hold passwords", web: "reading a web page", spending: "spending more than your limit", agent: "something that another agent wants to do" } as const;

export function listenToSession(): void {
  rpc.on("session.item", ({ sessionId, item }) => {
    if (sessionId === store.state.session?.id) put(item);
  });
  rpc.on("session.delta", ({ sessionId, itemId, text }) => {
    if (sessionId !== store.state.session?.id) return;
    const known = transcript.items.find((item) => item.id === itemId);
    if (known?.type === "assistant") put({ ...known, text: known.text + text });
    else if (!known) put({ type: "assistant", id: itemId, text, at: new Date().toISOString() });
  });
  rpc.on("session.status", ({ sessionId, ...status }) => {
    const { session, waitingElsewhere } = store.state;
    if (session?.id !== sessionId) {
      if (status.pending.length > (waitingElsewhere[sessionId] ?? 0)) notify("approval");
      store.set({ waitingElsewhere: { ...waitingElsewhere, [sessionId]: status.pending.length } });
      return;
    }
    const known = new Set(session.pending.map((request) => request.id));
    store.set({ session: { id: sessionId, ...status } });
    for (const request of status.pending) {
      if (!known.has(request.id)) announceUrgent(`The agent asks to approve ${REQUEST_NAMES[request.kind]}.`);
    }
    if (status.pending.some((request) => !known.has(request.id))) notify("approval");
    else if (session.running && !status.running) notify("finished");
    if (status.running !== session.running) {
      if (!status.running) speakFinished(true);
      announce(status.running ? "The agent is working." : "The agent has finished.");
    }
  });
}
