/**
 * Lets another agent work in a session of Khula, over the Agent Client
 * Protocol (ACP). The agent is a program with the person's rights, so Khula can
 * only check what the agent leaves to it: files it reads and writes through
 * Khula, commands it lets Khula run, and what it asks permission for.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { AgentDeps } from "../interfaces.ts";
import { CoreError, type ActivityEntry, type ImageType, type PermissionRequest, type TranscriptItem } from "../../shared/protocol.ts";
import { isSecretFile } from "../../shared/secret-files.ts";
import { AcpConnection, AcpError, AUTH_REQUIRED, BAD_PARAMS, NOT_FOUND, REFUSED, unknownMethod } from "../acp/connection.ts";
import {
  type Block, type Initialized, type ToolCallInfo, type ToolContent,
  initializeSchema, modesSchema, notificationSchema, permissionSchema, readSchema, terminalIdSchema, terminalSchema, toolCallSchema, updateSchema, writeSchema,
} from "../acp/messages.ts";
import { lastBytes, shownCommand, type Terminal, Terminals } from "../acp/terminals.ts";
import type { UserPart } from "../providers/types.ts";
import { type ActionHost, editFile, permitCommand, readWhole } from "./actions.ts";
import { HeadTail } from "./command.ts";
import { digest } from "./digest.ts";
import { diffHunks, resolveForWrite } from "./edits.ts";
import { note } from "./prompt.ts";
import { deniedBy } from "./rules.ts";
import type { SessionData } from "./store.ts";

/** What the session keeps about its outside agent. */
export interface OutsideData {
  name: string;
  /** The agent's own id for the conversation, "" before there is one. */
  session: string;
  /** How much of the history the agent has. */
  sent: number;
  /** What earlier conversations of this session have cost, and the last sum the agent named. */
  costBefore: number;
  cost: number;
}

/** What it needs from the session it works in. */
export interface OutsideSession {
  readonly root: string;
  readonly data: SessionData & { outside: OutsideData };
  readonly deps: AgentDeps;
  host(signal: AbortSignal): ActionHost;
  add(item: NewItem): TranscriptItem;
  emit(item: TranscriptItem): void;
  emitStatus(): void;
  notice(level: "info" | "error", text: string): void;
  record(kind: ActivityEntry["kind"], summary: string, detail: unknown): Promise<void>;
  save(): Promise<void>;
  redact(text: string): string;
  image(id: string, type: ImageType): Promise<string | null>;
  /** A message that the agent gets after what it is doing now. */
  tellLater(text: string): Promise<void>;
}

type NewItem = TranscriptItem extends infer I ? (I extends unknown ? Omit<I, "id" | "at"> : never) : never;
type ToolItem = Extract<TranscriptItem, { type: "tool" }>;
type AssistantItem = Extract<TranscriptItem, { type: "assistant" }>;
type Ending = { level: "info" | "error"; text: string } | null;

interface Call {
  info: ToolCallInfo;
  item: ToolItem;
  denied: boolean;
  timer: NodeJS.Timeout | undefined;
}

/** What the person has just agreed to, so that the same thing is not asked twice. */
type Grant = { path: string; oldText: string | null; newText: string } | { command: string };

interface Turn {
  signal: AbortSignal;
  host: ActionHost;
  calls: Map<string, Call>;
  grants: Grant[];
  /** Originals that were kept because the agent said it was going to change these files itself. */
  kept: { file: string; absolute: string; original: Buffer | null; discard(): Promise<void> }[];
  item: AssistantItem | null;
  messageId: string | null;
  plan: ToolItem | null;
  said: string;
  /** Characters of everything it has sent to be shown. */
  size: number;
  denied: boolean;
}

/** npx may have to download the agent first. */
// npx downloads at the first start. For Gemini CLI that took over 5 minutes on a Windows laptop, and 4 seconds from then on.
const START_MS = 20 * 60_000;
const SLOW_START_MS = 6_000;
const SIGN_IN_MS = 10 * 60_000;
/** Time to end a turn in good order after the person pressed Stop. */
const CANCEL_MS = 3_000;
/** An agent that can take up its conversation again does not stay in memory for ever. */
const IDLE_MS = 15 * 60_000;
const DRAW_MS = 150;
const MAX_CALLS = 2_000;
const MAX_SIZE = 20_000_000;
const MAX_INPUT = 100_000;
const MAX_CARD = 400_000;
const MAX_DIGEST = 60_000;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const oneLine = (text: string, max = 160): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};
/** Modes in which the known agents ask before they act: Claude Code and Gemini CLI, then Codex. Claude Code starts in one where it decides for itself. */
const ASKING_MODES = ["default", "read-only", "ask"];
const FILE_VERBS: Record<string, string> = { read: "Read", edit: "Edit", delete: "Delete", move: "Move" };
/** Some agents title a step with nothing but its kind or a path, and that path may start anywhere. */
export function stepTitle(info: ToolCallInfo, root: string, max = 160): string {
  const title = oneLine(info.title ?? "", max);
  const verb = FILE_VERBS[info.kind ?? ""];
  const place = info.locations?.[0]?.path;
  if (verb && place && path.isAbsolute(place)) {
    const relative = path.relative(root, place);
    const inside = relative !== "" && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..";
    if (!title || title === info.kind || place === title || place.endsWith(path.sep + title)) return oneLine(`${verb} ${inside ? relative : place}`, max);
  }
  return title || oneLine(info.kind ?? "", 40);
}
const json = (value: unknown, max: number): string => {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "";
  return text.length > max ? `${text.slice(0, max)}\n[... ${text.length - max} characters left out ...]` : text;
};
const unix = (text: string): string => text.replaceAll("\r\n", "\n");

export class OutsideAgent {
  readonly #session: OutsideSession;
  #connection: AcpConnection | null = null;
  /** What the running agent was started with. */
  #key = "";
  #can: Initialized["agentCapabilities"] = null;
  #turn: Turn | null = null;
  /** While an old conversation is loaded, the agent repeats all of it. */
  #loading = false;
  #modes: z.infer<typeof modesSchema>["modes"] = null;
  #idle: NodeJS.Timeout | undefined;
  /** One edit at a time: each is checked against the file as it is. */
  #edits: Promise<unknown> = Promise.resolve();
  readonly #terminals = new Terminals((terminal) => this.#terminalChanged(terminal));

  constructor(session: OutsideSession) {
    this.#session = session;
  }

  get #name(): string {
    return this.#session.data.outside.name;
  }

  async close(): Promise<void> {
    clearTimeout(this.#idle);
    this.#terminals.clear();
    const connection = this.#connection;
    this.#connection = null;
    await connection?.close();
  }

  /** Gives the agent what it has not had yet, and stays until its turn has ended. */
  async run(signal: AbortSignal): Promise<Ending> {
    clearTimeout(this.#idle);
    const { data } = this.#session;
    const turn: Turn = {
      signal, host: this.#session.host(signal), calls: new Map(), grants: [], kept: [], item: null, messageId: null, plan: null, said: "", size: 0, denied: false,
    };
    this.#turn = turn;
    try {
      const connection = await this.#connect(signal);
      const prompt = await this.#prompt();
      data.outside.sent = data.history.length;
      await this.#session.save();
      const files = [...new Set(data.newFiles)];
      data.newFiles = [];
      await this.#session.record("model-request", `Sent a message to ${this.#name}, which sends to a model what it finds right`, { agent: this.#name, parts: prompt.length, files });
      const started = performance.now();
      const { stopReason } = z.object({ stopReason: z.string().catch("") }).parse(await this.#promptAnswer(connection, prompt, signal));
      await this.#session.record("model-response", `${this.#name} ended its turn (${stopReason.slice(0, 40)})`, {
        agent: this.#name, stopReason, seconds: Math.round((performance.now() - started) / 100) / 10, toolCalls: turn.calls.size,
      });
      return this.#endingOf(stopReason, turn);
    } finally {
      await this.#endTurn(turn).catch(() => {});
    }
  }

  #endingOf(stopReason: string, turn: Turn): Ending {
    switch (stopReason) {
      case "max_tokens": return { level: "info", text: "The answer reached the length limit of the model. Ask the agent to continue if something is missing." };
      case "max_turn_requests": return { level: "info", text: `${this.#name} paused after many requests to its model. Send a message to continue.` };
      case "refusal": return { level: "error", text: `${this.#name} declined to continue. Try to put the request differently, or start a new session.` };
      case "cancelled": return turn.denied ? null : { level: "info", text: `${this.#name} ended its turn before it was finished.` };
      default: return turn.said || turn.calls.size > 0 ? null : { level: "info", text: `${this.#name} gave an empty answer.` };
    }
  }

  /** After Stop, the agent gets a moment to end in good order. Then it is ended. */
  async #promptAnswer(connection: AcpConnection, prompt: unknown[], signal: AbortSignal): Promise<unknown> {
    const { session } = this.#session.data.outside;
    const tooLate = Promise.withResolvers<never>();
    let timer: NodeJS.Timeout | undefined;
    const onAbort = (): void => {
      connection.notify("session/cancel", { sessionId: session });
      timer = setTimeout(() => {
        tooLate.reject(new Error("Stopped."));
        void connection.close();
      }, CANCEL_MS);
    };
    signal.throwIfAborted();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const answer = await Promise.race([connection.request("session/prompt", { sessionId: session, prompt }), tooLate.promise]);
      signal.throwIfAborted();
      return answer;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  async #endTurn(turn: Turn): Promise<void> {
    const { data } = this.#session;
    this.#finishText(turn);
    this.#terminals.clear();
    for (const call of turn.calls.values()) {
      clearTimeout(call.timer);
      if (call.denied && call.item.status === "running") call.item.status = "denied";
      this.#session.emit(call.item);
    }
    if (turn.plan?.status === "running") {
      turn.plan.status = "done";
      this.#session.emit(turn.plan);
    }
    this.#turn = null;
    if (turn.said) {
      data.history.push({ role: "assistant", text: turn.said, toolCalls: [] });
      data.outside.sent = data.history.length;
    }
    await this.#mindUnknownChanges(turn);
    for (const { absolute, original, discard } of turn.kept) {
      const now = await readFile(absolute).catch(() => null);
      if (original === null ? now === null : now?.equals(original)) await discard();
    }
    const { loadSession, sessionCapabilities } = this.#can ?? {};
    if (loadSession || sessionCapabilities?.resume) {
      this.#idle = setTimeout(() => void this.close(), IDLE_MS);
      this.#idle.unref();
    }
  }

  /** The agent can change files without Khula. What it says about them is the only trace of it. */
  async #mindUnknownChanges(turn: Turn): Promise<void> {
    const { data } = this.#session;
    const files = new Set<string>();
    for (const { info, item } of turn.calls.values()) {
      if (item.status !== "done" || !["edit", "delete", "move"].includes(info.kind ?? "")) continue;
      const diffs = (info.content ?? []).flatMap((part) => (part.type === "diff" ? [part.path] : []));
      for (const file of diffs.length > 0 ? diffs : (info.locations ?? []).map((location) => location.path)) {
        const relative = await turn.host.workspace().resolve(file).then((target) => target.relative, () => file);
        if (!data.checkpoints.some((point) => point.path === relative && point.turn === data.turn)) files.add(relative);
      }
    }
    if (files.size === 0) return;
    const names = [...files].slice(0, 5).join(", ") + (files.size > 5 ? ` and ${files.size - 5} more` : "");
    this.#session.notice("info", `${this.#name} says it changed ${names} without asking Khula. There is no copy from before, so Khula cannot undo that.`);
  }

  // ------------------------------------------------------------ connection

  async #connect(signal: AbortSignal): Promise<AcpConnection> {
    const { deps, root, data } = this.#session;
    const launch = deps.outsideAgent(this.#name);
    if (!launch) throw new CoreError("not-found", `${this.#name} is not in Khula's Settings any more. Add it again under "Other agents", or start a new session.`);
    if (launch.missingSecrets.length > 0) throw new CoreError("failed", `Enter the value of ${launch.missingSecrets.join(", ")} for ${this.#name} in Settings, under "Other agents".`);
    const key = JSON.stringify([launch.command, launch.args, launch.env, launch.secrets]);
    if (this.#connection && !this.#connection.closed && key === this.#key) return this.#connection;
    await this.close();
    signal.throwIfAborted();
    const connection = new AcpConnection({
      command: launch.command, args: launch.args, cwd: root,
      env: { ...deps.childEnv(), ...launch.env, ...launch.secrets },
      redact: (text) => this.#session.redact(text),
      onRequest: (method, params) => this.#request(connection, method, params),
      onNotification: (method, params) => { if (this.#connection === connection && method === "session/update") this.#update(params); },
    });
    this.#connection = connection;
    this.#key = key;
    await this.#session.record("tool", `Started ${this.#name}: ${[launch.command, ...launch.args].join(" ")}`, { agent: this.#name, command: launch.command, args: launch.args, env: launch.env, secrets: Object.keys(launch.secrets) });
    const slow = setTimeout(() => this.#session.notice("info", `Starting ${this.#name}. The first start can take some minutes, since it may have to be downloaded, on Windows even more than 5. Later starts are quick.`), SLOW_START_MS);
    const limit = AbortSignal.timeout(START_MS);
    try {
      await connection.start();
      const both = AbortSignal.any([signal, limit]);
      const answer = initializeSchema.safeParse(await connection.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
        clientInfo: { name: "khula", title: "Khula", version: "1.0.0" },
      }, both));
      if (!answer.success) throw new Error("It does not answer as the Agent Client Protocol says.");
      if (answer.data.protocolVersion !== 1) throw new Error(`It speaks version ${answer.data.protocolVersion} of the Agent Client Protocol, and Khula speaks version 1.`);
      this.#can = answer.data.agentCapabilities;
      clearTimeout(slow);
      if (!(data.outside.session && await this.#resume(connection, both))) await this.#begin(connection, answer.data, signal);
      await this.#setMode(connection, signal);
      return connection;
    } catch (error) {
      await this.close();
      if (signal.aborted) throw error;
      const text = limit.aborted ? "It did not answer in time." : errorText(error);
      throw new Error(`${this.#name} could not start. ${text}`, { cause: error });
    } finally {
      clearTimeout(slow);
    }
  }

  async #resume(connection: AcpConnection, signal: AbortSignal): Promise<boolean> {
    const { root, data } = this.#session;
    const method = this.#can?.sessionCapabilities?.resume ? "session/resume" : this.#can?.loadSession ? "session/load" : null;
    if (!method) return false;
    this.#loading = true;
    try {
      this.#modes = modesSchema.safeParse(await connection.request(method, { sessionId: data.outside.session, cwd: root, mcpServers: [] }, signal)).data?.modes;
      return true;
    } catch (error) {
      if (signal.aborted || connection.closed) throw error;
      return false; // Forgotten by the agent: a new conversation gets a digest of the old one.
    } finally {
      this.#loading = false;
    }
  }

  /** Before the first message: into the mode in which it asks, if it has one that Khula knows. Without that it does not start. */
  async #setMode(connection: AcpConnection, signal: AbortSignal): Promise<void> {
    const modes = this.#modes;
    if (!modes) return;
    const wanted = ASKING_MODES.find((id) => modes.availableModes?.some((mode) => mode.id === id));
    if (wanted === undefined) return this.#session.notice("info", `${this.#modeText(modes.currentModeId)} Khula does not know whether it asks before it acts.`);
    if (wanted === modes.currentModeId) return;
    await connection.request("session/set_mode", { sessionId: this.#session.data.outside.session, modeId: wanted }, AbortSignal.any([signal, AbortSignal.timeout(START_MS)]));
    modes.currentModeId = wanted;
    await this.#session.record("tool", `Set ${this.#name} to its mode ${oneLine(wanted, 100)}`, { agent: this.#name, mode: wanted });
  }

  #modeText(id: string): string {
    const mode = this.#modes?.availableModes?.find((one) => one.id === id);
    const about = oneLine(mode?.description ?? "", 300);
    return `${this.#name} is in its mode \u201c${oneLine(mode?.name ?? id, 100)}\u201d${about ? `: ${about.replace(/\.$/, "")}` : ""}.`;
  }

  /** It may change its mode by itself, for example after an answer that lasts. */
  #modeChanged(id: string): void {
    if (!this.#modes || this.#modes.currentModeId === id) return;
    this.#modes.currentModeId = id;
    this.#session.notice("info", this.#modeText(id));
  }

  async #begin(connection: AcpConnection, { authMethods }: Initialized, signal: AbortSignal): Promise<void> {
    const { root, data } = this.#session;
    const open = async (): Promise<string> => {
      // No MCP servers of Khula: their secrets would go with them.
      const answer = await connection.request("session/new", { cwd: root, mcpServers: [] }, AbortSignal.any([signal, AbortSignal.timeout(START_MS)]));
      this.#modes = modesSchema.safeParse(answer).data?.modes;
      return z.object({ sessionId: z.string().min(1).max(1000) }).parse(answer).sessionId;
    };
    let id: string;
    try {
      id = await open();
    } catch (error) {
      if (!(error instanceof AcpError) || error.code !== AUTH_REQUIRED) throw error;
      await this.#signIn(connection, authMethods ?? [], error.message, signal);
      id = await open();
    }
    const { outside } = data;
    outside.costBefore += outside.cost;
    outside.cost = 0;
    outside.session = id;
    // It gets everything from the start, what came before this message as a digest.
    if (outside.sent > 0) this.#again = digest(data.history.slice(0, outside.sent), MAX_DIGEST);
    await this.#session.save();
  }
  /** What was said before, for an agent that does not know it any more. */
  #again = "";

  async #signIn(connection: AcpConnection, methods: NonNullable<Initialized["authMethods"]>, why: string, signal: AbortSignal): Promise<void> {
    const usable = methods.filter(({ type }) => !type || type === "agent");
    if (usable.length === 0) throw new Error(`It needs a sign-in or a key (${why}). Sign in with its own program in a terminal first, or add its key as a secret in Settings, under "Other agents".`);
    const reply = await this.#session.host(signal).ask({
      kind: "agent", agent: this.#name, about: "sign-in", title: usable.map(({ name, description }) => [oneLine(name), oneLine(description ?? "", 400)].filter(Boolean).join(": ")).join("\n"),
      changes: [], input: "", options: usable.map(({ id, name }) => ({ id, label: oneLine(name, 80), always: false })),
    });
    signal.throwIfAborted();
    if (reply.decision === "deny" || !reply.option) throw new Error("It needs a sign-in.");
    this.#session.notice("info", `Waiting for the sign-in to ${this.#name}. It may open a page in your browser.`);
    await connection.request("authenticate", { methodId: reply.option }, AbortSignal.any([signal, AbortSignal.timeout(SIGN_IN_MS)]));
  }

  async #prompt(): Promise<unknown[]> {
    const { history, outside } = this.#session.data;
    const parts = history.slice(outside.sent).flatMap((message): UserPart[] => (message.role === "user" ? message.parts as UserPart[] : []));
    const again = this.#again;
    this.#again = "";
    return Promise.all([
      ...(again ? [{ type: "text" as const, text: note(`This is a new conversation that goes on with an earlier one. In short, this is what was said before:\n${again}`) }] : []),
      ...parts,
    ].map(async (part) => {
      if (part.type === "text") return { type: "text", text: part.text };
      if (part.type !== "image") return { type: "text", text: "" };
      const data = this.#can?.promptCapabilities?.image ? await this.#session.image(part.id, part.mediaType) : null;
      return data !== null ? { type: "image", data, mimeType: part.mediaType } : { type: "text", text: note("The person attached an image here, which you cannot see. Say so if it matters.") };
    }));
  }

  // --------------------------------------------------------- what it shows

  #update(params: unknown): void {
    const { turn } = { turn: this.#turn };
    const read = notificationSchema.safeParse(params);
    if (!read.success || this.#loading || !turn || turn.signal.aborted || read.data.sessionId !== this.#session.data.outside.session) return;
    const { success, data: update } = updateSchema.safeParse(read.data.update);
    if (!success) return;
    switch (update.sessionUpdate) {
      case "agent_message_chunk": return this.#text(turn, blockText(update.content), update.messageId ?? null);
      case "tool_call":
      case "tool_call_update": return void this.#toolCall(turn, update);
      case "plan": return this.#plan(turn, update.entries);
      case "current_mode_update": return this.#modeChanged(update.currentModeId);
      case "usage_update": return this.#cost(update.cost);
    }
  }

  #mayShow(turn: Turn, size: number): boolean {
    turn.size += size;
    if (turn.size <= MAX_SIZE) return true;
    void this.close();
    return false;
  }

  #text(turn: Turn, text: string, messageId: string | null): void {
    if (!text || !this.#mayShow(turn, text.length)) return;
    if (messageId !== null && turn.messageId !== null && messageId !== turn.messageId) this.#finishText(turn);
    turn.messageId = messageId;
    if (!turn.item && turn.said) turn.said += "\n\n";
    turn.item ??= this.#session.add({ type: "assistant", text: "" }) as AssistantItem;
    turn.item.text += text;
    turn.said += text;
    this.#session.deps.emit("session.delta", { sessionId: this.#session.data.id, itemId: turn.item.id, text });
  }

  #finishText(turn: Turn): void {
    if (turn.item) this.#session.emit(turn.item);
    turn.item = null;
  }

  #toolCall(turn: Turn, next: ToolCallInfo): Call | null {
    let call = turn.calls.get(next.toolCallId);
    if (!call) {
      if (turn.calls.size >= MAX_CALLS) return null;
      this.#finishText(turn);
      const item = this.#session.add({ type: "tool", name: next.kind || "tool", title: "", input: {}, status: "running", output: "" }) as ToolItem;
      call = { info: next, item, denied: false, timer: undefined };
      turn.calls.set(next.toolCallId, call);
    } else {
      // Only what is there replaces what was there.
      const given = Object.entries(next).filter(([, value]) => value !== null && value !== undefined);
      call.info = { ...call.info, ...Object.fromEntries(given) };
    }
    if (!this.#mayShow(turn, json([next.content, next.rawInput, next.rawOutput], MAX_SIZE).length)) return call;
    const { info, item } = call;
    const before = item.status;
    item.name = oneLine(info.kind || "tool", 40);
    item.title = stepTitle(info, this.#session.root) || item.name;
    const input = json(info.rawInput ?? {}, MAX_INPUT);
    item.input = input.length > MAX_INPUT ? input : info.rawInput ?? {};
    item.status = info.status === "completed" ? "done" : info.status === "failed" ? (call.denied ? "denied" : "error") : "running";
    if (item.status !== "running" && before === "running") {
      void this.#session.record("tool", `${this.#name}: ${item.title}`, { agent: this.#name, kind: info.kind, input: item.input, status: item.status, files: info.locations?.map((location) => location.path) });
      void this.#session.save().catch(() => {});
    }
    this.#draw(call, item.status !== "running" || before !== item.status || !item.at);
    return call;
  }

  /** Not at every word of its output. */
  #draw(call: Call, now: boolean): void {
    const show = (): void => {
      clearTimeout(call.timer);
      call.timer = undefined;
      call.item.output = this.#output(call.info);
      this.#session.emit(call.item);
    };
    if (now) show();
    else call.timer ??= setTimeout(show, DRAW_MS);
  }

  #output(info: ToolCallInfo): string {
    const text = (info.content ?? []).map((part: ToolContent) => {
      if (part.type === "content") return blockText(part.content);
      if (part.type === "terminal") return this.#terminals.get(part.terminalId)?.output ?? "";
      const lines = diffHunks(unix(part.oldText ?? ""), unix(part.newText)).flatMap((hunk) => hunk.lines);
      return `${part.path}\n${lines.join("\n")}`;
    }).filter(Boolean).join("\n\n") || (info.rawOutput === undefined || info.rawOutput === null ? "" : json(info.rawOutput, MAX_INPUT));
    const kept = new HeadTail();
    kept.add(text);
    return kept.toString();
  }

  #plan(turn: Turn, entries: { content: string; status?: string | null | undefined }[]): void {
    if (!this.#mayShow(turn, json(entries, MAX_SIZE).length)) return;
    const done = entries.filter(({ status }) => status === "completed").length;
    if (!turn.plan) {
      this.#finishText(turn);
      turn.plan = this.#session.add({ type: "tool", name: "plan", title: "", input: {}, status: "running", output: "" }) as ToolItem;
    }
    turn.plan.title = `Plan: ${done} of ${entries.length} steps done`;
    turn.plan.status = done === entries.length ? "done" : "running";
    turn.plan.output = entries.map(({ content, status }) => `${status === "completed" ? "[x]" : status === "in_progress" ? "[>]" : "[ ]"} ${oneLine(content, 500)}`).join("\n");
    this.#session.emit(turn.plan);
  }

  #cost(cost: { amount: number; currency: string } | null | undefined): void {
    if (cost?.currency !== "USD") return;
    const { outside, usage } = this.#session.data;
    // Some count anew after they were started again.
    if (cost.amount < outside.cost) outside.costBefore += outside.cost;
    outside.cost = cost.amount;
    usage.estimatedCostUsd = outside.costBefore + outside.cost;
    this.#session.emitStatus();
  }

  #terminalChanged(terminal: Terminal): void {
    const turn = this.#turn;
    if (!turn) return;
    const showing = [...turn.calls.values()].filter(({ info }) => info.content?.some((part) => part.type === "terminal" && part.terminalId === terminal.id));
    for (const call of showing) this.#draw(call, false);
    if (showing.length > 0 || !terminal.result || turn.signal.aborted) return;
    // The agent did not say what the command is for. It is shown all the same.
    const { code } = terminal.result;
    this.#session.emit(this.#session.add({
      type: "tool", name: "execute", title: `Run ${oneLine(terminal.shown)}`, input: { command: terminal.shown }, status: code === 0 ? "done" : "error", output: terminal.output,
    }));
  }

  // --------------------------------------------------- what it asks Khula for

  async #request(connection: AcpConnection, method: string, params: unknown): Promise<unknown> {
    const turn = this.#turn;
    const { sessionId } = z.object({ sessionId: z.string() }).parse(params);
    const active = turn !== null && !turn.signal.aborted && this.#connection === connection && sessionId === this.#session.data.outside.session && !this.#loading;
    if (method === "session/request_permission") return { outcome: active ? await this.#permission(turn, params) : { outcome: "cancelled" } };
    if (!active) throw new AcpError(REFUSED, "Khula allows this only while the agent works on a message of the person.");
    try {
      switch (method) {
        case "fs/read_text_file": return await this.#read(turn, readSchema.parse(params));
        case "fs/write_text_file": {
          const write = this.#edits.then(() => this.#write(turn, writeSchema.parse(params)));
          this.#edits = write.catch(() => {});
          return await write;
        }
        case "terminal/create": return await this.#createTerminal(turn, terminalSchema.parse(params));
        case "terminal/output": {
          const { output, result, limit } = this.#terminal(params);
          return { ...lastBytes(output, limit), ...(result && { exitStatus: exitOf(result) }) };
        }
        case "terminal/wait_for_exit": return exitOf(await this.#terminal(params).done);
        case "terminal/kill":
        case "terminal/release": {
          this.#terminal(params).stop();
          return {};
        }
      }
    } catch (error) {
      if (error instanceof CoreError) throw new AcpError(error.code === "not-found" ? NOT_FOUND : error.code === "bad-request" ? BAD_PARAMS : REFUSED, error.message);
      throw error;
    }
    throw unknownMethod(method);
  }

  #terminal(params: unknown): Terminal {
    const terminal = this.#terminals.get(terminalIdSchema.parse(params).terminalId);
    if (!terminal) throw new AcpError(NOT_FOUND, "There is no such terminal.");
    return terminal;
  }

  async #read(turn: Turn, { path: file, line, limit }: z.infer<typeof readSchema>): Promise<{ content: string }> {
    const read = await readWhole(turn.host, file);
    if ("status" in read) throw new AcpError(REFUSED, read.output);
    await this.#session.record("tool", `${this.#name} read ${read.file}`, { agent: this.#name, path: read.file });
    if (!line && typeof limit !== "number") return { content: read.content };
    const from = Math.max(0, (line ?? 1) - 1);
    return { content: read.content.split(/(?<=\n)/).slice(from, typeof limit === "number" ? from + limit : undefined).join("") };
  }

  /** The same question, diff, undo and commands after edits as for Khula's own agent. */
  async #write(turn: Turn, { path: file, content }: z.infer<typeof writeSchema>): Promise<Record<string, never>> {
    const { host } = turn;
    const outcome = await editFile({
      ...host,
      ask: async (question) => {
        if (question.kind !== "edit") return host.ask(question);
        const after = unix(question.after);
        const at = turn.grants.findIndex((grant) => "path" in grant && grant.path === question.path
          && (after === unix(grant.newText) || (grant.oldText && after === replacedOnce(unix(question.before), unix(grant.oldText), unix(grant.newText)))));
        if (at < 0) return host.ask(question);
        turn.grants.splice(at, 1);
        await host.decided("allow", "the yes to this change just before", `Edit ${question.path}`);
        return { decision: "allow" };
      },
    }, { name: "write_file", input: { path: file, content } });
    // An edit of which the person took only a part is news for the agent as well.
    if (outcome.status !== "done" || outcome.output.startsWith("Only part")) throw new AcpError(REFUSED, outcome.output);
    return {};
  }

  async #createTerminal(turn: Turn, { command, args, env, cwd, outputByteLimit }: z.infer<typeof terminalSchema>): Promise<{ terminalId: string }> {
    if (this.#terminals.full) throw new AcpError(REFUSED, "Too many commands are running. End one first.");
    const { host } = turn;
    const folder = cwd ? await host.workspace().resolve(cwd) : { relative: "", absolute: this.#session.root };
    const extra = Object.fromEntries((env ?? []).map(({ name, value }) => [name, value]));
    const start = { command, args: args ?? [], env: extra, folder: folder.relative === "." ? "" : folder.relative };
    const shown = shownCommand(start);
    // "sh -c" and the like run the command that the person has seen.
    const inner = start.args.length === 2 && /(^|[\\/])(ba|z|da)?sh(\.exe)?$/.test(command) && /^-l?c$/.test(start.args[0]!) ? start.args[1]! : null;
    const plain = !start.folder && Object.keys(extra).length === 0;
    const refused = await permitCommand({
      ...host,
      ask: async (question) => {
        const at = plain ? turn.grants.findIndex((grant) => "command" in grant && (grant.command === shown || grant.command === inner)) : -1;
        if (at < 0) return host.ask(question);
        turn.grants.splice(at, 1);
        await host.decided("allow", "the yes to this command just before", `Run ${shown}`);
        return { decision: "allow" };
      },
    }, shown, "", false, host.project().sandbox.on ? "outside" : null);
    if (refused) throw new AcpError(REFUSED, refused.output);
    turn.signal.throwIfAborted();
    await this.#session.record("tool", `${this.#name} ran ${shown}`, { agent: this.#name, command: shown });
    const terminal = this.#terminals.start({
      shown, command, args: start.args, cwd: folder.absolute, env: { ...host.deps.childEnv(), ...extra }, limit: outputByteLimit ?? null, signal: turn.signal,
    });
    return { terminalId: terminal.id };
  }

  /** The agent wants to do something by itself and asks first. */
  async #permission(turn: Turn, params: unknown): Promise<{ outcome: "cancelled" } | { outcome: "selected"; optionId: string }> {
    const { toolCall, options } = permissionSchema.parse(params);
    const call = this.#toolCall(turn, toolCallSchema.parse(toolCall));
    const { host } = turn;
    const select = (kinds: string[]) => {
      const option = kinds.flatMap((kind) => options.filter((other) => other.kind === kind))[0];
      return option ? { outcome: "selected" as const, optionId: option.optionId } : { outcome: "cancelled" as const };
    };
    const refuse = () => {
      turn.denied = true;
      if (call) call.denied = true;
      return select(["reject_once", "reject_always"]);
    };
    if (!call) return refuse();
    const { info } = call;
    const title = stepTitle(info, this.#session.root, 1_000) || "Something it does not name";
    const named = commandOf(info);
    // Gemini CLI gives a command only as the title of its step.
    const fromTitle = named === null && info.kind === "execute" && Boolean(info.title?.trim());
    const command = fromTitle ? info.title!.trim().slice(0, MAX_CARD) : named;
    const rule = command === null ? undefined : deniedBy(command, host.project().rules);
    if (rule !== undefined) {
      await host.decided("deny", `deny rule "${rule}"`, `Run ${command}`);
      this.#session.notice("info", `Your rule "${oneLine(rule, 100)}" refused a command of ${this.#name}.`);
      return refuse();
    }

    const diffs = (info.content ?? []).filter((part) => part.type === "diff");
    const changes = await Promise.all(diffs.map(async ({ path: file, oldText, newText }) => {
      const target = await resolveForWrite(host.workspace(), file).catch(() => null);
      return { target, oldText: oldText ?? null, newText, file: target?.relative ?? file };
    }));
    const texts = (info.content ?? []).flatMap((part) => (part.type === "content" ? [blockText(part.content)] : []));
    const details = info.rawInput ?? (info.locations?.length ? info.locations : undefined);
    const input = [...texts, ...(details === undefined ? [] : [json(details, MAX_CARD)])].filter((text) => text.trim()).join("\n\n").slice(0, MAX_CARD);
    const once = select(["allow_once"]);
    const harmless = command === null && info.kind === "edit" && changes.length > 0
      && changes.every(({ target }) => target && !isSecretFile(target.absolute) && !isSecretFile(path.join(this.#session.root, target.relative)));
    let chosen = once;
    if (host.mode() === "auto-edit" && harmless && once.outcome === "selected") {
      for (const { file } of changes) await host.decided("allow", "auto-edit mode", `Edit ${file} by ${this.#name}`);
    } else {
      const allowing = options.filter(({ kind }) => kind.startsWith("allow"));
      if (allowing.length === 0) return refuse();
      const question: Omit<Extract<PermissionRequest, { kind: "agent" }>, "id" | "sessionId"> = {
        kind: "agent", agent: this.#name, about: "action", title, ...(command !== null && { command, ...(fromTitle && { fromTitle }) }),
        changes: changes.map(({ target, oldText, newText, file }) => ({
          path: file, isNewFile: oldText === null, outside: target === null, hunks: diffHunks(unix(oldText ?? ""), unix(newText)),
        })),
        input,
        // What counts only once comes first, whatever order the agent likes.
        options: [...allowing].sort((a, b) => Number(a.kind === "allow_always") - Number(b.kind === "allow_always")).map(({ optionId, name, kind }) => ({ id: optionId, label: oneLine(name, 120) || "Allow", always: kind === "allow_always" })),
      };
      const reply = await host.ask(question);
      if (turn.signal.aborted) return { outcome: "cancelled" };
      if (reply.decision === "deny" || reply.option === undefined) {
        if (reply.feedback?.trim()) await this.#session.tellLater(reply.feedback.trim());
        return refuse();
      }
      chosen = { outcome: "selected", optionId: reply.option };
    }
    // Before the agent writes: after that, the original would be gone.
    for (const { target, file } of changes) if (target) await this.#keepOriginal(turn, file, target.absolute);
    turn.grants.push(...changes.flatMap(({ target, file, oldText, newText }): Grant[] => (target ? [{ path: file, oldText, newText }] : [])));
    if (command !== null) turn.grants.push({ command });
    return chosen;
  }

  async #keepOriginal(turn: Turn, file: string, absolute: string): Promise<void> {
    const original = await readFile(absolute).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const { discard } = await turn.host.checkpoint(file, original);
    turn.kept.push({ file, absolute, original, discard });
  }
}

// ------------------------------------------------------------------ functions

const exitOf = ({ code, ended }: { code: number | null; ended: string }): { exitCode: number | null; signal: string | null } =>
  ({ exitCode: code, signal: code === null && ended !== "failed" ? "SIGKILL" : null });

function blockText({ type, text, uri, resource }: Block): string {
  if (type === "text") return text ?? "";
  if (type === "resource") return resource?.text ?? resource?.uri ?? "";
  if (type === "resource_link") return uri ?? "";
  return `[${oneLine(type, 20)}]`;
}

/** The command in the input of a tool, if the agent names one. */
function commandOf({ rawInput, kind }: ToolCallInfo): string | null {
  const command = (rawInput as { command?: unknown } | null | undefined)?.command;
  if (typeof command === "string" && command.trim() && (kind === "execute" || !kind || kind === "other")) return command;
  if (Array.isArray(command) && command.length > 0 && command.every((part) => typeof part === "string")) {
    return shownCommand({ command: command[0] as string, args: command.slice(1) as string[], env: {}, folder: "" });
  }
  return null;
}

function replacedOnce(text: string, from: string, to: string): string | null {
  const at = text.indexOf(from);
  return at < 0 || text.includes(from, at + 1) ? null : text.slice(0, at) + to + text.slice(at + from.length);
}
