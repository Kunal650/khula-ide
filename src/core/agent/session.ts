/** One conversation: its state, its permission requests and its turn loop. */
import { createHash, randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { AgentDeps, McpTool, Workspace } from "../interfaces.ts";
import {
  CoreError,
  type ActivityEntry, type AgentMode, type CheckpointFile, type NewFile, type NewImage, type PermissionReply, type PermissionRequest, type ProjectInfo,
  type SentImage, type SessionState, type TranscriptItem,
} from "../../shared/protocol.ts";
import { publicUrl, redact } from "../providers/errors.ts";
import {
  ProviderError,
  type Message, type ModelResponse, type ProviderFactory, type ToolCall, type ToolResult, type ToolSpec, type UserPart,
} from "../providers/types.ts";
import type { WebPage } from "../web/page.ts";
import { checkFiles, filePartsOf } from "./files.ts";
import { dropImages, hasImages, keepImages, partsOf, readImage, withImages } from "./images.ts";
import { checkNow } from "./check.ts";
import { Processes } from "./processes.ts";
import { type ActionHost, type Outcome, type Question, describeProcess, editFile, executeCommand, startProcess, readForModel, readWeb, useMcpTool } from "./actions.ts";
import { resolveForWrite } from "./edits.ts";
import { digest } from "./digest.ts";
import { OutsideAgent, type OutsideSession } from "./outside.ts";
import { type McpOffer, offerMcpTools } from "./mcp.ts";
import { type HelperTool, helperToolSpecs, runHelper } from "./helpers.ts";
import { findSkills, type Skill, skillText } from "./skills.ts";
import { continuation, helperPrompt, modeNote, note, sandboxNote, skillNote, SUMMARY_REQUEST, systemPrompt } from "./prompt.ts";
import { isSecretFile } from "../../shared/secret-files.ts";
import { ActivityLog, type Checkpoint, closeToolCalls, type SessionData, sessionDir, writeAtomic } from "./store.ts";
import { parseTool, runReadTool, type ToolInput, toolSpecs, toolTitle } from "./tools.ts";

const DEFAULT_CONTEXT_LIMIT = 150_000;
const MAX_RETRIES = 2;
/** A reply that takes longer than this is worth a word about other models. */
const SLOW_SECONDS = 60;

/** "3.2 s" or "3 min 16 s" */
export function duration(seconds: number): string {
  if (seconds < 59.95) return `${seconds.toFixed(1)} s`;
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)} min ${whole % 60} s`;
}
const MAX_PAUSES = 5;
/** Turns in a row whose tool calls were all unusable. */
const MAX_BAD_TURNS = 4;
const MAX_INSTRUCTIONS = 50_000;
/** session.stop returns by then even if something hangs. */
const STOP_WAIT_MS = 700;
const PLAN_OK = "The person approved the plan. The mode is now \"ask\": carry the plan out; each edit and command still needs approval.";

type ToolItem = Extract<TranscriptItem, { type: "tool" }>;
type AssistantItem = Extract<TranscriptItem, { type: "assistant" }>;

interface Pending {
  request: PermissionRequest;
  settle: (reply: PermissionReply) => void;
}

export interface SessionOptions {
  deps: AgentDeps;
  providerFactory: ProviderFactory;
  maxModelCalls: number;
  root: string;
  data: SessionData;
}

export class AgentSession {
  readonly data: SessionData;
  readonly root: string;
  readonly dir: string;
  readonly log: ActivityLog;
  readonly #deps: AgentDeps;
  readonly #providerFactory: ProviderFactory;
  readonly #maxModelCalls: number;
  readonly #pending = new Map<string, Pending>();
  readonly #processes = new Processes(() => this.#emitStatus());
  #controller: AbortController | null = null;
  #run: Promise<void> = Promise.resolve();
  /** The turn reads no more messages, but has not quite ended. */
  #closing = false;
  #undoing = false;
  #deleted = false;
  #saving: Promise<void> = Promise.resolve();
  /** Rebuilt for each send, and when trust changes. */
  #system: { trusted: boolean; text: string } | null = null;
  /** The MCP tools of this turn. They change only from one send to the next. */
  /** In place of Khula's own agent. */
  readonly #outside: OutsideAgent | null;
  #mcp: McpOffer = { specs: [], tools: new Map(), left: "" };

  constructor(options: SessionOptions) {
    this.data = options.data;
    this.root = options.root;
    this.#deps = options.deps;
    this.#providerFactory = options.providerFactory;
    this.#maxModelCalls = options.maxModelCalls;
    this.dir = sessionDir(options.deps.dataDir, options.root, options.data.id);
    this.log = new ActivityLog(this.dir);
    this.#outside = options.data.outside ? new OutsideAgent(this.#forOutside(options.data as OutsideSession["data"])) : null;
  }

  get running(): boolean {
    return this.#controller !== null;
  }

  state(): SessionState {
    return structuredClone({ id: this.data.id, transcript: this.data.transcript, ...this.#status() });
  }

  // ------------------------------------------------------------- requests

  async send(text: string, newImages: NewImage[] = [], files: NewFile[] = []): Promise<void> {
    if (typeof text !== "string" || (!text.trim() && newImages.length === 0 && files.length === 0)) throw new CoreError("bad-request", "The message is empty.");
    this.#project();
    checkFiles(files);
    const images = await keepImages(this.dir, newImages);
    try {
      await this.#sendWith(text, images, files);
    } catch (error) {
      await dropImages(this.dir, images);
      throw error;
    }
  }

  /** An image of this session's transcript. */
  image(id: string): Promise<NewImage> {
    const found = this.data.transcript.flatMap((item) => (item.type === "user" ? item.images ?? [] : [])).find((image) => image.id === id);
    if (!found) throw new CoreError("not-found", "There is no such image in this session.");
    return readImage(this.dir, found);
  }

  async #sendWith(text: string, images: SentImage[], files: NewFile[]): Promise<void> {
    if (this.#closing) await this.#run;
    if (this.#controller && !this.#closing) return this.#sendWhileRunning(text, images, files);
    this.#assertIdle();
    if (!this.#project().trusted && this.data.outside) throw new CoreError("untrusted", "Other agents run only in projects you have marked as trusted.");
    const controller = new AbortController();
    this.#controller = controller;
    const { data } = this;
    data.offersPlan = this.#mode() === "plan";
    data.lastRequest = "";
    data.updatedAt = new Date().toISOString();
    if (!data.transcript.some((item) => item.type === "user")) data.title = titleFrom(text) || titleFrom(files[0]?.name ?? "") || "Image";
    this.#system = null;
    // An outside agent has skills and commands of its own.
    const skill = this.#outside ? [] : await this.#skillFor(text);
    // Notes first: they are about what came before.
    const parts = [...this.#takeNotes(), ...this.#takeWaiting(), ...skill];
    // A new image is worth a new try: the last one may have been the problem.
    if (images.length > 0) data.noImagesAt = "";
    data.lastRequest = joined(data.lastRequest, text);
    data.history.push({ role: "user", parts: [...parts, ...partsOf(images), ...filePartsOf(files), ...(text.trim() ? [{ type: "text" as const, text }] : [])] });
    this.#noteAttached(images, files);
    const item = this.#addItem({ type: "user", text, ...(images.length > 0 && { images }), ...(files.length > 0 && { files }) });
    data.turn = item.id;
    try {
      await this.save();
    } catch (error) {
      data.history.pop();
      data.transcript.splice(data.transcript.indexOf(item), 1);
      this.#controller = null;
      throw new CoreError("failed", `The session could not be saved: ${errorText(error)}`);
    }
    this.#emitItem(item);
    this.#emitStatus();
    this.#run = this.#turn(controller.signal);
  }

  /** The agent reads it with the results of the tools it is using now, or right after its answer. */
  async #sendWhileRunning(text: string, images: SentImage[], files: NewFile[]): Promise<void> {
    this.#project();
    const item = this.#addItem({ type: "user", text, waiting: true, ...(images.length > 0 && { images }), ...(files.length > 0 && { files }) });
    try {
      await this.save();
    } catch (error) {
      if (item.waiting) {
        this.data.transcript.splice(this.data.transcript.indexOf(item), 1);
        throw new CoreError("failed", `The session could not be saved: ${errorText(error)}`);
      }
    }
    this.#emitItem(item);
  }

  async stop(): Promise<void> {
    if (!this.#controller) return;
    this.#controller.abort();
    for (const { settle } of [...this.#pending.values()]) settle({ decision: "deny" });
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.#run, new Promise<void>((r) => (timer = setTimeout(r, STOP_WAIT_MS)))]);
    clearTimeout(timer);
  }

  /** The person ends something the agent started. */
  async stopProcess(id: string): Promise<void> {
    const command = this.#processes.stop(id);
    this.data.notes.push(`The person stopped process ${id} (${command}).`);
    await this.#record("tool", `Stopped by person: ${command}`, { process: id, command, by: "person" });
    await this.save();
  }

  async setMode(mode: AgentMode): Promise<void> {
    if (mode !== "ask" && mode !== "plan" && mode !== "auto-edit") {
      throw new CoreError("bad-request", "Unknown mode.");
    }
    if (mode === "plan" && this.data.outside) {
      throw new CoreError("bad-request", `Plan mode works only with Khula's own agent. Ask ${this.data.outside.name} for a plan in words.`);
    }
    if (mode === "auto-edit" && !this.#project().trusted) {
      throw new CoreError("untrusted", "Auto-edit works only in projects you have marked as trusted.");
    }
    this.data.mode = mode;
    if (mode === "plan") {
      for (const { request, settle } of [...this.#pending.values()]) {
        if (request.kind !== "plan" && request.kind !== "read" && request.kind !== "web" && request.kind !== "spending") settle({ decision: "deny", feedback: "I switched to plan mode." });
      }
    }
    await this.save();
    this.#emitStatus();
  }

  reply(requestId: string, reply: PermissionReply): void {
    const pending = this.#pending.get(requestId);
    if (!pending) throw new CoreError("not-found", "This request is no longer waiting for an answer.");
    if (!["allow", "allow-always", "deny"].includes(reply?.decision)) {
      throw new CoreError("bad-request", "Unknown decision.");
    }
    if (reply.feedback !== undefined && typeof reply.feedback !== "string") {
      throw new CoreError("bad-request", "Feedback must be text.");
    }
    const offered = pending.request.kind === "agent" ? pending.request.options : [];
    const option = reply.decision === "deny" ? undefined : offered.find(({ id }) => id === reply.option);
    if (offered.length > 0 ? reply.decision !== "deny" && !option : reply.option !== undefined) throw new CoreError("bad-request", "Choose one of the options of this request.");
    if (reply.acceptedHunks !== undefined) {
      const { request } = pending;
      const count = request.kind === "edit" ? request.hunks.length : 0;
      const valid = request.kind === "edit" && Array.isArray(reply.acceptedHunks) &&
        reply.acceptedHunks.every((n) => Number.isInteger(n) && n >= 0 && n < count) &&
        new Set(reply.acceptedHunks).size === reply.acceptedHunks.length;
      if (!valid) throw new CoreError("bad-request", "The list of accepted changes is not valid.");
    }
    pending.settle(structuredClone(reply));
  }

  /** What each file was before the first of these requests touched it. */
  #originals(points: readonly Checkpoint[]): Checkpoint[] {
    return points.filter((point, i) => points.findIndex((other) => other.path === point.path) === i);
  }

  /** Those of the latest request that changed something. */
  #lastPoints(): Checkpoint[] {
    const { checkpoints } = this.data;
    return checkpoints.filter((point) => point.turn === checkpoints.at(-1)?.turn);
  }

  async undo(scope: "last" | "all"): Promise<string[]> {
    this.#assertIdle();
    this.#project();
    const { data } = this;
    const chosen = scope === "last" ? this.#lastPoints() : [...data.checkpoints];
    if (chosen.length === 0) return [];
    this.#undoing = true;
    try {
      const workspace = this.#workspace();
      const backups = path.join(this.dir, "backups", new Date().toISOString().replaceAll(":", "-"));
      const restored: string[] = [];
      const failed: string[] = [];
      // Latest first: one file can be reached under two names, through a link.
      for (const point of this.#originals(chosen).toReversed()) {
        try {
          const target = await resolveForWrite(workspace, point.path);
          const exists = await workspace.exists(target.relative);
          if (exists) await writeAtomic(path.join(backups, target.relative), await readFile(target.absolute));
          if (point.copy !== null) {
            const original = await readFile(path.join(this.dir, "checkpoints", point.copy), "utf8");
            await workspace.write(target.relative, original);
          } else if (exists) {
            await workspace.delete(target.relative);
          }
          restored.push(point.path);
          data.checkpoints = data.checkpoints.filter((other) => other.path !== point.path || !chosen.includes(other));
        } catch (error) {
          failed.push(`${point.path} (${errorText(error)})`);
        }
      }
      if (restored.length > 0) {
        data.notes.push(`The person undid your changes to these files, which are now as they were before ${scope === "last" ? "your last request that changed files" : "you changed them"}: ${restored.join(", ")}. Read them again before you edit them.`);
        this.#emitItem(this.#addItem({
          type: "notice", level: "info",
          text: `Undid the agent's changes to ${restored.join(", ")}${scope === "last" ? " from the last request" : ""}. The versions before the undo are kept in ${backups}.`,
        }));
      }
      await this.#record("undo", `Undid changes to ${restored.length} file(s)`, { scope, restored, failed, backups });
      await this.save();
      this.#emitStatus();
      if (failed.length > 0) throw new CoreError("failed", `Not everything could be restored: ${failed.join("; ")}`);
      return restored;
    } finally {
      this.#undoing = false;
    }
  }

  /** Ends all activity; the object must not be used afterwards. */
  async close(options: { remove: boolean }): Promise<void> {
    await this.stop();
    await this.#outside?.close();
    this.#processes.stopAll();
    if (options.remove) this.#deleted = true;
    await this.#saving;
    if (options.remove) await rm(this.dir, { recursive: true, force: true });
  }

  /** The person changed or removed the outside agent: what runs must not go on as it was. */
  async endOutside(): Promise<void> {
    await this.stop();
    await this.#outside?.close();
  }

  /** Writes the state as it is when the write begins, one write at a time. */
  save(): Promise<void> {
    const write = this.#saving.then(async () => {
      if (this.#deleted) return;
      await writeAtomic(path.join(this.dir, "session.json"), JSON.stringify(this.data));
    });
    this.#saving = write.catch(() => {});
    return write;
  }

  // ---------------------------------------------------------- the turn loop

  async #turn(signal: AbortSignal): Promise<void> {
    let ending: { level: "info" | "error"; text: string } | null = null;
    try {
      if (!this.#outside) await this.#offerMcp(signal);
      for (;;) {
        ending = this.#outside ? await this.#runOutside(this.#outside, signal) : await this.#loop(signal);
        if (ending?.level === "error" || !this.data.transcript.some(isWaiting)) break;
        if (ending) this.#notice(ending.level, ending.text);
        this.data.history.push({ role: "user", parts: [...this.#takeNotes(), ...this.#takeWaiting()] });
        await this.save();
      }
      // From here on a message starts a turn of its own.
      this.#closing = true;
    } catch (error) {
      if (signal.aborted) {
        ending = { level: "info", text: "Stopped." };
        this.data.notes.push("The person stopped the previous turn before it was finished.");
      } else {
        ending = { level: "error", text: this.#redact(errorText(error)) };
        await this.#record("error", ending.text, {
          kind: error instanceof ProviderError ? error.kind : "failed",
        }).catch(() => {});
      }
    }
    this.#closing = true;
    if (ending && this.data.transcript.some(isWaiting)) {
      ending.text += " The agent has not read your last message yet. It will read it together with the next one you send.";
    }
    closeToolCalls(this.data, "Not run: the turn ended before this.");
    for (const item of this.data.transcript) {
      if (item.type === "tool" && item.status === "running") {
        item.status = "error";
        item.output ||= "Not finished.";
        this.#emitItem(item);
      }
    }
    if (ending) this.#emitItem(this.#addItem({ type: "notice", ...ending }));
    this.data.updatedAt = new Date().toISOString();
    await this.save().catch(() => {});
    this.#controller = null;
    this.#closing = false;
    this.#emitStatus();
  }

  async #runOutside(agent: OutsideAgent, signal: AbortSignal): Promise<{ level: "info" | "error"; text: string } | null> {
    const tooDear = await this.#mindSpending(signal);
    return tooDear ? { level: "info", text: tooDear } : agent.run(signal);
  }

  #forOutside(data: OutsideSession["data"]): OutsideSession {
    return {
      root: this.root,
      data,
      deps: this.#deps,
      host: (signal) => this.#host(signal),
      add: (item) => this.#addItem(item),
      emit: (item) => this.#emitItem(item),
      emitStatus: () => this.#emitStatus(),
      notice: (level, text) => this.#notice(level, text),
      record: (kind, summary, detail) => this.#record(kind, summary, detail),
      save: () => this.save(),
      redact: (text) => this.#redact(text),
      image: (id, type) => readImage(this.dir, { id, type }).then((image) => image.data, () => null),
      tellLater: (text) => this.#sendWhileRunning(text, [], []),
    };
  }

  /** Looks for skills, and reads the one that the message begins with, as in "/release 1.2". */
  async #skillFor(text: string): Promise<UserPart[]> {
    this.#skills = await findSkills({ personal: this.#deps.personalSkills, project: this.#project().trusted ? this.root : null });
    const name = /^\/([\w.-]+)(?=\s|$)/.exec(text.trimStart())?.[1]?.toLowerCase();
    const skill = this.#usableSkills().find((other) => other.name.toLowerCase() === name);
    if (!skill) return [];
    try {
      const read = await skillText(skill);
      this.data.newFiles.push(`(skill ${skill.name})`);
      return [{ type: "text", text: skillNote(skill.name, read) }];
    } catch (error) {
      this.#notice("error", `The skill ${skill.name} could not be read: ${errorText(error)}`);
      return [];
    }
  }

  /** Those of the project end with its trust, also in the middle of a turn. */
  #usableSkills(): Skill[] {
    const { trusted } = this.#project();
    return this.#skills.filter(({ from }) => trusted || from === "personal");
  }

  /** The tools of this turn. A message sent right after start waits for the servers. */
  async #offerMcp(signal: AbortSignal): Promise<void> {
    const { mcp } = this.#deps;
    const late = this.#project().trusted ? await mcp.settled(signal) : [];
    signal.throwIfAborted();
    const { left } = this.#mcp;
    this.#mcp = offerMcpTools(this.#project().trusted ? mcp.tools() : []);
    if (this.#mcp.left && this.#mcp.left !== left) this.#notice("info", this.#mcp.left);
    if (late.length > 0) this.#notice("info", `Still connecting to ${late.join(", ")}. The agent does not have these MCP tools for this message.`);
  }

  /** Returns what to tell the person at the end, if anything. */
  async #loop(signal: AbortSignal): Promise<{ level: "info" | "error"; text: string } | null> {
    const { data } = this;
    /** The answer on screen; a repeated request writes into it again. */
    const screen: { item: AssistantItem | null } = { item: null };
    let retries = 0;
    let pauses = 0;
    let badTurns = 0;
    let shortenFor: "limit" | "overflow" | null = null;
    let overflowed = false;
    let droppedRaw = false;
    let triedWithoutImages = false;
    let nudged = false;

    for (let calls = 0; calls < this.#maxModelCalls; calls++) {
      signal.throwIfAborted();
      if (this.#mode() === "plan") data.offersPlan = true;
      const tooDear = await this.#mindSpending(signal);
      if (tooDear) return { level: "info", text: tooDear };
      let response: ModelResponse;
      try {
        shortenFor ??= this.#isTooLong() ? "limit" : null;
        if (shortenFor) {
          await this.#compact(shortenFor === "overflow", signal);
          shortenFor = null;
        }
        response = await this.#answer(signal, screen);
      } catch (error) {
        // An attempt that did not get to an answer says nothing about images.
        const giveUp = (): never => {
          if (triedWithoutImages) data.noImagesAt = "";
          throw error;
        };
        if (signal.aborted || !(error instanceof ProviderError)) return giveUp();
        if (!triedWithoutImages && data.noImagesAt !== data.endpoint && hasImages(data.history)
          && (/image|vision|multi-?modal/i.test(error.message) || (error.kind === "bad-request" && (droppedRaw || !data.history.some(hasRaw))))) {
          // Not known yet to be the reason: only if the same request then works is it said.
          triedWithoutImages = true;
          data.noImagesAt = data.endpoint;
          await this.#record("error", this.#redact(error.message), { kind: error.kind, retrying: true, withoutImages: true });
          continue;
        }
        const canRetry =
          (error.kind === "retry" && retries++ < MAX_RETRIES) ||
          (error.kind === "overflow" && !overflowed && (overflowed = true)) ||
          // The vendor may no longer accept its own earlier content. Leaving
          // all of it out is always valid.
          (error.kind === "bad-request" && !droppedRaw && data.history.some(hasRaw) && (droppedRaw = true));
        if (!canRetry) return giveUp();
        if (error.kind === "overflow") shortenFor = "overflow";
        if (error.kind === "bad-request") data.rawEpoch++;
        await this.#record("error", this.#redact(error.message), { kind: error.kind, retrying: true });
        continue;
      }
      if (triedWithoutImages) {
        triedWithoutImages = false;
        this.#notice("info", `${this.#deps.getModel().model} did not accept the attached image, so the agent works without it. A model that can see images gets it again.`);
      }
      screen.item = null;
      retries = 0;
      overflowed = false;

      if (response.stopReason === "refusal") {
        // What came before a refusal must not be used or sent back.
        return { level: "error", text: `The model declined to continue${response.stopDetail ? ` (${response.stopDetail})` : ""}. Try to put the request differently, or start a new session.` };
      }
      const { text, toolCalls, raw, stopReason } = response;
      if (text || toolCalls.length > 0) {
        data.history.push({
          role: "assistant", text, toolCalls,
          ...(raw === undefined ? {} : { raw, rawKey: this.#lastRawKey }),
        });
        await this.save();
      }

      if (stopReason === "pause") {
        if (++pauses > MAX_PAUSES) return { level: "error", text: "The model paused too often without finishing." };
        continue;
      }
      if (toolCalls.length === 0) {
        if (stopReason === "max-tokens") return { level: "info", text: "The answer reached the length limit of the model. Ask it to continue if something is missing." };
        if (stopReason === "other") return { level: "error", text: `The model stopped early (${response.stopDetail ?? "no reason given"}).` };
        const last = data.history.at(-1);
        // Small local models often end like this after their last tool call.
        if (!text && !nudged && last?.role === "user") {
          nudged = true;
          last.parts.push({ type: "text", text: note("Your answer was empty. If the work is not finished, go on with it. If it is, tell the person in a sentence or two what you did, what you checked and what is still open.") });
          await this.save();
          continue;
        }
        return text ? null : { level: "info", text: "The model gave an empty answer." };
      }

      // Calls are complete only if the model stopped in order to make them.
      const cut = stopReason !== "tool-use";
      const allBad = await this.#runTools(toolCalls, cut, signal);
      signal.throwIfAborted();
      badTurns = allBad ? badTurns + 1 : 0;
      if (cut && stopReason !== "max-tokens") return { level: "error", text: `The model stopped early (${response.stopDetail ?? "no reason given"}).` };
      if (badTurns >= MAX_BAD_TURNS) return { level: "error", text: "The model repeatedly made tool calls that could not be read. Try again, or use another model." };
    }
    return { level: "info", text: `Paused after ${this.#maxModelCalls} model requests in one turn. Send a message to continue.` };
  }

  /** Before each request. Returns why to stop, if the person does not want to spend more. */
  async #mindSpending(signal: AbortSignal): Promise<string | null> {
    const { data } = this;
    const { spendUsd: limit } = this.#deps.getLimits();
    if (limit === null) return null;
    const spent = data.usage.estimatedCostUsd;
    if (spent === null) {
      if (!this.#toldNoPrice) this.#notice("info", "Khula does not know the price of a model used in this session, so your spending limit cannot stop it.");
      this.#toldNoPrice = true;
      return null;
    }
    if (spent < Math.max(limit, data.spendingAllowed)) return null;
    const reply = await this.#ask({ kind: "spending", spentUsd: spent, limitUsd: limit }, signal);
    signal.throwIfAborted();
    if (reply.decision !== "deny") {
      data.spendingAllowed = spent + limit;
      await this.save();
      return null;
    }
    if (reply.feedback?.trim()) data.notes.push(`The person stopped you at their spending limit and said: ${reply.feedback.trim()}`);
    return `Stopped at your spending limit: this session has cost about $${spent.toFixed(2)}. Send a message to be asked again, or change the limit in Settings.`;
  }

  /** Asks for the next answer and shows it as it arrives. */
  async #answer(signal: AbortSignal, screen: { item: AssistantItem | null }): Promise<ModelResponse> {
    let text = "";
    const previous = screen.item?.text ?? "";
    if (screen.item) {
      screen.item.text = "";
      this.#emitItem(screen.item);
    }
    const onText = (delta: string) => {
      if (signal.aborted) return;
      text += delta;
      screen.item ??= this.#addItem({ type: "assistant", text: "" });
      screen.item.text = text;
      this.#deps.emit("session.delta", { sessionId: this.data.id, itemId: screen.item.id, text: delta });
    };
    try {
      const response = await this.#request(this.data.history, this.#toolSpecs(), "turn", signal, onText);
      // The size the next request will at least have.
      if (this.data.floorTokens < 0) this.data.floorTokens = this.data.lastInputTokens;
      return response;
    } catch (error) {
      if (signal.aborted && text) this.data.history.push({ role: "assistant", text, toolCalls: [] });
      throw error;
    } finally {
      if (screen.item) {
        screen.item.text ||= previous;
        this.#emitItem(screen.item);
      }
      this.#emitStatus();
    }
  }

  #toolSpecs(): ToolSpec[] {
    return [...toolSpecs(this.data.offersPlan, this.#skills.length > 0), ...this.#mcp.specs];
  }

  #lastRawKey = "";
  /** Pages read lately, so that the rest of a long one needs no second visit. */
  readonly #pages = new Map<string, WebPage>();
  /** Changes only from one send to the next. */
  #skills: Skill[] = [];
  #toldSlow = false;
  #toldNoPrice = false;

  async #request(
    history: Message[], tools: ToolSpec[], purpose: "turn" | "summary", signal: AbortSignal, onText: (delta: string) => void,
  ): Promise<ModelResponse> {
    const { data } = this;
    const config = this.#deps.getModel();
    const provider = this.#providerFactory(config, this.#deps.secrets.get(config));
    const system = await this.#systemText();
    const rawKey = hash([config.provider, config.model, provider.endpoint, system, tools, data.rawEpoch]);

    const baseUrl = publicUrl(provider.endpoint);
    const endpoint = `${config.provider} ${config.model} ${baseUrl}`;
    // The whole conversation goes to a server that has not seen it.
    if (data.endpoint !== endpoint) data.newFiles.push(...data.filesInHistory);
    data.endpoint = endpoint;
    const kept = withValidRaw(history, rawKey);
    const messages = await withImages(this.dir, kept, data.noImagesAt !== endpoint);
    const files = [...new Set(data.newFiles)];
    const commandOutputs = data.newCommands;
    data.filesInHistory = [...new Set([...data.filesInHistory, ...files])];
    data.newFiles = [];
    data.newCommands = [];
    await this.#record("model-request", `Sent ${messages.length} message(s) to ${config.model}`, {
      provider: config.provider, model: config.model, baseUrl, purpose, messages: messages.length, files, commandOutputs,
    });

    const onRetry = (reason: string): void => {
      if (signal.aborted) return;
      const text = `The model server ${reason}. Trying again, which can take a minute.`;
      this.#notice("info", text);
      void this.#record("error", text, { retrying: true });
    };
    const started = performance.now();
    const response = await abortable(provider.stream({ system, messages, tools, signal, onText, onRetry }), signal);

    const seconds = (performance.now() - started) / 1000;
    if (seconds >= SLOW_SECONDS && !this.#toldSlow) {
      this.#toldSlow = true;
      this.#notice("info", `${config.model} took ${duration(seconds)} for one reply. If that is usual, another model may be faster: see Settings.`);
    }

    this.#lastRawKey = rawKey;
    const { usage } = response;
    this.#count(response);
    data.lastInputTokens = usage
      ? usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
      : Math.ceil((system.length + JSON.stringify(kept).length) / 4);
    await this.#record("model-response", `${config.model} answered in ${duration(seconds)} (${response.stopReason})`, {
      usage, seconds: Math.round(seconds * 10) / 10, costUsd: response.costUsd, stopReason: response.stopReason, toolCalls: response.toolCalls.map((c) => c.name),
      ...(response.servedBy ? { servedBy: response.servedBy } : {}),
    });
    if (response.stopReason === "overflow") {
      throw new ProviderError("overflow", "The conversation is too long for this model.");
    }
    return response;
  }

  #count({ usage, costUsd }: ModelResponse): void {
    const total = this.data.usage;
    if (usage) {
      total.inputTokens += usage.inputTokens;
      total.outputTokens += usage.outputTokens;
      total.cacheReadTokens += usage.cacheReadTokens;
      total.cacheWriteTokens += usage.cacheWriteTokens;
    }
    total.estimatedCostUsd = total.estimatedCostUsd === null || costUsd === null ? null : total.estimatedCostUsd + costUsd;
  }

  /** Several at a time, each with its own conversation. Only their reports come into this one. */
  async #askHelpers({ tasks }: Extract<ToolInput, { name: "ask_helpers" }>["input"], item: ToolItem, signal: AbortSignal): Promise<Outcome> {
    const steps = tasks.map(() => "Starting");
    const show = (): void => {
      item.output = tasks.map(({ title }, i) => `${title}: ${steps[i]}`).join("\n");
      this.#emitItem(item);
    };
    show();
    const reports = await Promise.all(tasks.map(async ({ title, task }, i) => {
      const step = (text: string): void => {
        if (signal.aborted) return;
        steps[i] = text;
        show();
      };
      const report = await this.#runHelper(title, task, step, signal).catch((error: unknown) => {
        signal.throwIfAborted();
        return { ok: false, text: this.#redact(errorText(error)) };
      });
      step(report.ok ? "Finished" : "Failed");
      return report;
    }));
    return {
      status: reports.some(({ ok }) => ok) ? "done" : "error",
      output: reports.map(({ ok, text }, i) => `## ${tasks[i]!.title}${ok ? "" : " (failed)"}\n${text}`).join("\n\n"),
    };
  }

  #runHelper(title: string, task: string, step: (text: string) => void, signal: AbortSignal): ReturnType<typeof runHelper> {
    const { data } = this;
    // One model for all of it: what a vendor adds to its answers is valid only there.
    const config = this.#deps.getModel();
    const provider = this.#providerFactory(config, this.#deps.secrets.get(config));
    const system = helperPrompt({ projectName: this.#project().name, platform: process.platform });
    const tools = helperToolSpecs();
    const helper = `Helper "${title}"`;
    let tokens = 0;
    let files: string[] = [];
    const host: ActionHost = {
      ...this.#host(signal),
      // Fails closed: nothing that needs a yes is open to a helper.
      ask: () => Promise.reject(new CoreError("failed", "This needs the person's yes, for example because the file may hold passwords or keys. A helper cannot ask for it. Leave it out, and say so in your report.")),
    };
    return runHelper({
      signal,
      isFull: () => tokens > (config.contextLimit || DEFAULT_CONTEXT_LIMIT) * 0.8,
      mustStop: () => {
        const { spendUsd: limit } = this.#deps.getLimits();
        const spent = data.usage.estimatedCostUsd;
        return limit !== null && spent !== null && spent >= Math.max(limit, data.spendingAllowed) ? "Stopped, because the session has reached the person's spending limit." : null;
      },
      onStep: async ({ name, input }) => {
        const what = toolTitle(name, input);
        step(what);
        await this.#record("tool", `${helper}: ${what}`, { helper: title, name, input });
      },
      read: async (tool) => {
        const { status, output, files: read = [] } = await abortable(this.#readForHelper(host, tool), signal);
        files.push(...read);
        return { output, isError: status !== "done" };
      },
      request: async (messages) => {
        const sent = [...new Set(files)];
        files = [];
        await this.#record("model-request", `${helper}: sent ${messages.length} message(s) to ${config.model}`, {
          helper: title, provider: config.provider, model: config.model, baseUrl: publicUrl(provider.endpoint), purpose: "helper", messages: messages.length, files: sent,
        });
        const started = performance.now();
        const response = await abortable(provider.stream({ system, messages, tools, signal, onText: () => {}, onRetry: () => {} }), signal);
        this.#count(response);
        const { usage, stopReason, costUsd } = response;
        tokens = usage ? usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens : Math.ceil(JSON.stringify(messages).length / 4);
        await this.#record("model-response", `${helper}: ${config.model} answered in ${duration((performance.now() - started) / 1000)} (${stopReason})`, {
          helper: title, usage, costUsd, stopReason, toolCalls: response.toolCalls.map((c) => c.name),
        });
        this.#emitStatus();
        if (stopReason === "overflow") throw new ProviderError("overflow", "The conversation is too long for this model.");
        return response;
      },
    }, task);
  }

  async #readForHelper(host: ActionHost, tool: HelperTool): Promise<Outcome & { files?: string[] }> {
    switch (tool.name) {
      case "read_file": return readForModel(host, tool);
      case "check_file": return checkNow(host, tool.input.path);
      default: return { status: "done", ...await runReadTool(tool, this.#workspace()) };
    }
  }

  async #systemText(): Promise<string> {
    const { trusted, name, instructionsFile } = this.#project();
    if (this.#system?.trusted === trusted) return this.#system.text;
    let instructions: { file: string; text: string } | null = null;
    if (trusted && instructionsFile) {
      try {
        const { absolute } = await this.#workspace().resolve(instructionsFile);
        if (isSecretFile(absolute)) throw new CoreError("failed", "it is a link to a file that usually holds passwords or keys.");
        const { content } = await this.#workspace().read(instructionsFile);
        instructions = { file: instructionsFile, text: content.slice(0, MAX_INSTRUCTIONS) };
        this.data.newFiles.push(instructionsFile);
      } catch (error) {
        this.#notice("error", `The project instructions in ${instructionsFile} could not be read: ${errorText(error)}`);
      }
    }
    const text = systemPrompt({ projectName: name, platform: process.platform, instructions, skills: this.#usableSkills() });
    this.#system = { trusted, text };
    return text;
  }

  // ----------------------------------------------------------- compaction

  #isTooLong(): boolean {
    const limit = this.#deps.getModel().contextLimit || DEFAULT_CONTEXT_LIMIT;
    return this.data.lastInputTokens > Math.max(limit, this.data.floorTokens * 1.5);
  }

  /** Replaces the history sent to the model by a summary; the transcript stays. */
  async #compact(overflow: boolean, signal: AbortSignal): Promise<void> {
    const { data } = this;
    const ask: Message = { role: "user", parts: [{ type: "text", text: SUMMARY_REQUEST }] };
    const attempts: (() => Promise<ModelResponse>)[] = [];
    const silent = () => {};
    if (!overflow) {
      attempts.push(() => this.#request([...data.history, ask], this.#toolSpecs(), "summary", signal, silent));
    }
    // When the conversation itself does not fit, summarise extracts of it.
    const limit = this.#deps.getModel().contextLimit || DEFAULT_CONTEXT_LIMIT;
    for (const divisor of [1, 4, 16]) {
      const text = `${digest(data.history, Math.floor((limit * 2) / divisor))}\n\n${SUMMARY_REQUEST}`;
      attempts.push(() =>
        this.#request([{ role: "user", parts: [{ type: "text", text }] }], [], "summary", signal, silent));
    }
    let summary = "";
    for (const [i, attempt] of attempts.entries()) {
      try {
        const { text, stopReason } = await attempt();
        if (stopReason !== "refusal") summary = text.trim();
        if (summary) break;
      } catch (error) {
        const again = error instanceof ProviderError && error.kind === "overflow" && i < attempts.length - 1;
        if (!again) throw error;
      }
    }
    if (!summary) throw new ProviderError("unknown", "The conversation is too long, and the model could not summarise it. Start a new session.");

    data.toldMode = "";
    data.history = [{
      role: "user",
      parts: [
        { type: "text", text: continuation({ summary, request: data.lastRequest, changedFiles: this.#originals(data.checkpoints).map((c) => c.path) }) },
        ...this.#takeNotes(),
      ],
    }];
    data.lastInputTokens = 0;
    data.floorTokens = -1;
    data.filesInHistory = [];
    this.#notice("info", "The conversation became long, so the model now works from a summary of it. Everything is still shown here.");
    await this.save();
    this.#emitStatus();
  }

  // ---------------------------------------------------------------- tools

  /** Runs the calls of one answer in order and appends one message with all
   *  results. Returns whether none of the calls could be read. */
  async #runTools(calls: ToolCall[], cut: boolean, signal: AbortSignal): Promise<boolean> {
    const { data } = this;
    let bad = 0;
    for (const call of calls) {
      const mcpTool = this.#mcp.tools.get(call.name);
      const item = this.#addItem({
        type: "tool", name: call.name, title: mcpTool ? mcpTitle(mcpTool) : toolTitle(call.name, call.input), input: call.input, status: "running", output: "",
      }) as ToolItem;
      this.#emitItem(item);
      // On disk first: after a crash it is visible that this had begun.
      await this.save();
      let outcome: Outcome;
      if (signal.aborted) {
        outcome = { status: "error", output: "Not run: the person stopped the turn." };
      } else if (cut) {
        bad++;
        outcome = { status: "error", output: "Not run: your answer reached the length limit, so this call may be incomplete. Make it again in smaller parts." };
      } else if (call.invalid !== undefined) {
        bad++;
        outcome = { status: "error", output: `Not run: the input is not valid JSON: ${JSON.stringify({ INVALID_JSON: call.invalid.slice(0, 2000) })}` };
      } else if (mcpTool) {
        try {
          outcome = await useMcpTool(this.#host(signal), mcpTool, call.input);
        } catch (error) {
          outcome = { status: "error", output: signal.aborted ? "Stopped by the person." : errorText(error) };
        }
        if (outcome.status !== "denied") data.newCommands.push(`mcp:${mcpTool.server}/${mcpTool.name}`);
      } else {
        let tool: ToolInput | undefined;
        try {
          tool = parseTool(call.name, call.input);
          outcome = await this.#runTool(tool, item, signal);
        } catch (error) {
          if (!tool) bad++;
          outcome = { status: "error", output: signal.aborted ? "Stopped by the person." : errorText(error) };
        }
      }
      item.status = outcome.status;
      item.output = outcome.output;
      const result: ToolResult = {
        type: "tool-result", callId: call.id, output: outcome.output, isError: outcome.status !== "done",
      };
      data.results.push(result);
      await this.#record("tool", item.title, {
        name: call.name, ...(mcpTool ? { server: mcpTool.server, tool: mcpTool.name } : {}), input: call.input, status: outcome.status,
      });
      await this.save();
      this.#emitItem(item);
      this.#emitStatus();
    }
    data.history.push({ role: "user", parts: [...data.results, ...this.#takeNotes(), ...(signal.aborted ? [] : this.#takeWaiting())] });
    data.results = [];
    await this.save();
    return bad === calls.length;
  }

  async #runTool(tool: ToolInput, item: ToolItem, signal: AbortSignal): Promise<Outcome> {
    switch (tool.name) {
      case "write_file":
      case "edit_file":
        return editFile(this.#host(signal), tool);
      case "run_command": {
        const outcome = await executeCommand(this.#host(signal), tool, (output) => {
          item.output = output;
          this.#emitItem(item);
        });
        if (outcome.status !== "denied") this.data.newCommands.push(this.#redact(tool.input.command));
        return outcome;
      }
      case "start_process": {
        const outcome = await startProcess(this.#host(signal), this.#processes, tool);
        if (outcome.status !== "denied") this.data.newCommands.push(this.#redact(tool.input.command));
        return outcome;
      }
      case "read_process": {
        const { process: id, wait_seconds } = tool.input;
        const reading = await this.#processes.read(id, (wait_seconds ?? 5) * 1000, signal);
        this.data.newCommands.push(`(output of process ${id})`);
        return describeProcess(id, reading);
      }
      case "stop_process":
        return { status: "done", output: `Stopped: ${this.#processes.stop(tool.input.process)}` };
      case "propose_plan": {
        if (this.#mode() !== "plan") {
          return { status: "error", output: "There is no need for a plan: the mode is not \"plan\". Go ahead with the work." };
        }
        const reply = await this.#ask({ kind: "plan", plan: tool.input.plan }, signal);
        if (reply.decision === "deny") {
          return { status: "denied", output: `The person did not approve the plan.${reply.feedback?.trim() ? ` They said: ${reply.feedback.trim()}` : ""} The mode is still "plan".` };
        }
        if (this.#mode() === "plan") await this.#switchMode("ask");
        return { status: "done", output: PLAN_OK };
      }
      case "read_web_page": {
        const outcome = await abortable(readWeb(this.#host(signal), this.#pages, tool), signal);
        if (outcome.status === "done") this.data.newCommands.push(`(web page ${this.#redact(tool.input.url)})`);
        return outcome;
      }
      case "ask_helpers": {
        const outcome = await this.#askHelpers(tool.input, item, signal);
        this.data.newCommands.push(`(reports of ${tool.input.tasks.length} helper${tool.input.tasks.length === 1 ? "" : "s"})`);
        return outcome;
      }
      case "use_skill": {
        const { name, file } = tool.input;
        const skill = this.#usableSkills().find((other) => other.name.toLowerCase() === name.replace(/^\//, "").toLowerCase());
        if (!skill) throw new CoreError("not-found", `There is no skill "${name}". Skills: ${this.#usableSkills().map((other) => other.name).join(", ") || "none"}.`);
        const output = await skillText(skill, file);
        this.data.newFiles.push(`(skill ${skill.name}${file ? `: ${file}` : ""})`);
        return { status: "done", output };
      }
      case "check_file":
        return checkNow(this.#host(signal), tool.input.path);
      case "read_file": {
        const { files, ...outcome } = await abortable(readForModel(this.#host(signal), tool), signal);
        this.data.newFiles.push(...files);
        return outcome;
      }
      default: {
        const { output, files } = await abortable(runReadTool(tool, this.#workspace()), signal);
        this.data.newFiles.push(...files);
        return { status: "done", output };
      }
    }
  }

  #modelServer(): string {
    if (this.data.outside) return `${this.data.outside.name}, which can send it on to its model`;
    const { provider, baseUrl } = this.#deps.getModel();
    return provider === "anthropic" ? "Anthropic" : baseUrl ? publicUrl(baseUrl) : "OpenAI";
  }

  #host(signal: AbortSignal): ActionHost {
    return {
      deps: this.#deps,
      signal,
      project: () => this.#project(),
      workspace: () => this.#workspace(),
      mode: () => this.#mode(),
      switchMode: (mode) => this.#switchMode(mode),
      ask: (question) => this.#ask(question, signal),
      modelServer: () => this.#modelServer(),
      decided: (decision, by, what) => this.#record("permission", `${decision === "allow" ? "Allowed" : "Denied"} by ${by}: ${what}`, { decision, by }),
      notice: async (level, text) => this.#notice(level, text),
      sending: ({ server, name }, input) => this.#record("tool", `Sent input to the MCP server ${server} (${name})`, { server, tool: name, input }),
      ran: (what, detail) => this.#record("tool", what, detail),
      checkpoint: (file, original) => this.#checkpoint(file, original),
    };
  }

  async #checkpoint(file: string, original: Uint8Array | null): Promise<{ discard(): Promise<void> }> {
    const { checkpoints, turn } = this.data;
    if (checkpoints.some((c) => c.path === file && c.turn === turn)) return { discard: async () => {} };
    const copy = original ? randomUUID() : null;
    if (original && copy) await writeAtomic(path.join(this.dir, "checkpoints", copy), original);
    const point = { path: file, created: original === null, copy, turn };
    checkpoints.push(point);
    // On disk before the file changes, so that a crash cannot lose the original.
    await this.save();
    return {
      discard: async () => {
        checkpoints.splice(checkpoints.indexOf(point), 1);
        await this.save();
      },
    };
  }

  async #ask(question: Question, signal: AbortSignal): Promise<PermissionReply> {
    signal.throwIfAborted();
    const id = randomUUID();
    const request = { id, sessionId: this.data.id, ...question } as PermissionRequest;
    const reply = await new Promise<PermissionReply>((settle) => {
      this.#pending.set(id, { request, settle });
      this.#emitStatus();
    });
    this.#pending.delete(id);
    this.#emitStatus();
    const what = question.kind === "edit" ? `edit ${question.path}` : question.kind === "command" ? `run ${question.command}`
      : question.kind === "mcp" ? `use ${question.server}: ${question.tool}` : question.kind === "read" ? `read ${question.path}` : question.kind === "web" ? `read ${question.url}`
      : question.kind === "agent" ? `${question.agent}: ${question.about === "sign-in" ? "sign in" : question.command ? `run ${question.command}` : question.title}`
      : question.kind === "spending" ? `go on past the spending limit, at $${question.spentUsd.toFixed(2)}` : "plan";
    const by = signal.aborted ? "stop" : "person";
    await this.#record("permission", `${reply.decision === "deny" ? "Denied" : "Allowed"} by ${by}: ${what}`, { ...reply, by });
    return reply;
  }

  // -------------------------------------------------------------- helpers

  #assertIdle(): void {
    if (this.#controller || this.#undoing) throw new CoreError("busy", "The agent is still working in this session.");
  }

  #project(): ProjectInfo {
    const project = this.#deps.getProject();
    if (project?.root !== this.root) throw new CoreError("no-project", "The project of this session is not open.");
    return project;
  }

  #workspace(): Workspace {
    this.#project();
    const workspace = this.#deps.getWorkspace();
    if (!workspace) throw new CoreError("no-project", "The project of this session is not open.");
    return workspace;
  }

  /** The mode that counts now: auto-edit ends when trust is withdrawn. */
  #mode(): AgentMode {
    const project = this.#deps.getProject();
    if (this.data.mode === "auto-edit" && project?.root === this.root && !project.trusted) this.data.mode = "ask";
    return this.data.mode;
  }

  async #switchMode(mode: AgentMode): Promise<void> {
    this.data.mode = mode;
    await this.save();
    this.#emitStatus();
  }

  /** Notes for the next user message, with the mode if it is news. */
  #takeNotes(): UserPart[] {
    const { data } = this;
    const notes = data.notes.map(note);
    data.notes = [];
    const trusted = this.#deps.getProject()?.trusted ?? false;
    const mode = this.#mode();
    const project = this.#deps.getProject();
    const box = trusted && project?.sandbox.on ? { network: project.sandbox.network || process.platform === "win32", hidesSecrets: process.platform !== "win32" } : null;
    const told = `${mode} ${trusted}${box ? ` sandbox ${box.network}` : ""}`;
    // What the modes mean is about the tools of Khula's own agent.
    if (told !== data.toldMode && !data.outside) notes.push(modeNote(mode, trusted));
    const before = /sandbox.*/.exec(data.toldMode)?.[0];
    if (before !== /sandbox.*/.exec(told)?.[0] && !data.outside) notes.push(sandboxNote(box));
    data.toldMode = told;
    return notes.map((text) => ({ type: "text", text }));
  }

  /** Messages sent while the agent worked, for the next user message. */
  #takeWaiting(): UserPart[] {
    const { data } = this;
    return data.transcript.filter(isWaiting).flatMap((item): UserPart[] => {
      delete item.waiting;
      this.#emitItem(item);
      data.lastRequest = joined(data.lastRequest, item.text);
      this.#noteAttached(item.images ?? [], item.files ?? []);
      return [{ type: "text", text: note("The person sent this while you were working:") }, ...partsOf(item.images), ...filePartsOf(item.files), ...(item.text.trim() ? [{ type: "text" as const, text: item.text }] : [])];
    });
  }

  /** For the activity log, which lists what goes to the model server. */
  #noteAttached(images: readonly SentImage[], files: readonly NewFile[]): void {
    this.data.newFiles.push(...images.map(({ id, type }) => `(attached ${type.slice(6)} image ${id.slice(0, 8)})`), ...files.map(({ name }) => `(attached file ${JSON.stringify(name)})`));
  }

  #addItem<T extends TranscriptItem extends infer I ? (I extends unknown ? Omit<I, "id" | "at"> : never) : never>(
    item: T,
  ): Extract<TranscriptItem, { type: T["type"] }> {
    const full = { ...item, id: randomUUID(), at: new Date().toISOString() } as unknown as
      Extract<TranscriptItem, { type: T["type"] }>;
    this.data.transcript.push(full);
    return full;
  }

  #notice(level: "info" | "error", text: string): void {
    this.#emitItem(this.#addItem({ type: "notice", level, text: this.#redact(text) }));
  }

  #emitItem(item: TranscriptItem): void {
    this.#deps.emit("session.item", { sessionId: this.data.id, item: structuredClone(item) });
  }

  #status(): Omit<SessionState, "id" | "transcript"> {
    return {
      title: this.data.title,
      agent: this.data.outside?.name ?? null,
      mode: this.#mode(),
      running: this.running,
      usage: this.data.usage,
      changedFiles: this.#originals(this.data.checkpoints).map(fileOf),
      lastChange: this.#lastChange(),
      pending: [...this.#pending.values()].map((p) => p.request),
      processes: this.#processes.running(),
    };
  }

  #lastChange(): SessionState["lastChange"] {
    const points = this.#lastPoints();
    if (points.length === 0) return null;
    const message = this.data.transcript.find((item) => item.type === "user" && item.id === points[0]!.turn);
    return { request: message?.type === "user" ? titleFrom(message.text) : "", files: points.map(fileOf), earlier: points.length < this.data.checkpoints.length };
  }

  #emitStatus(): void {
    this.#deps.emit("session.status", { sessionId: this.data.id, ...structuredClone(this.#status()) });
  }

  #record(kind: ActivityEntry["kind"], summary: string, detail: unknown): Promise<void> {
    if (this.#deleted) return Promise.resolve();
    return this.log.append({
      at: new Date().toISOString(),
      sessionId: this.data.id,
      kind,
      summary: this.#redact(summary),
      detail: redactDeep(detail, (text) => this.#redact(text)),
    });
  }

  #redact(text: string): string {
    return redact(text, this.#deps.secrets.values());
  }
}

// ------------------------------------------------------------------ functions

const joined = (...texts: string[]): string => texts.filter(Boolean).join("\n\n");

const isWaiting = (item: TranscriptItem): item is Extract<TranscriptItem, { type: "user" }> =>
  item.type === "user" && item.waiting === true;

const fileOf = ({ path, created }: Checkpoint): CheckpointFile => ({ path, created });

function titleFrom(text: string): string {
  const line = text.trim().split("\n")[0]!.replace(/\s+/g, " ").trim();
  return line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line;
}

function mcpTitle({ server, name }: McpTool): string {
  const line = `Use ${server}: ${name}`.replace(/\s+/g, " ");
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
}

function hasRaw(message: Message): boolean {
  return message.role === "assistant" && message.raw !== undefined;
}

/**
 * Vendor content is valid only for the model, system prompt and tools it was
 * made with. It can be left out from the start of a conversation, but not from
 * the middle: once a message does not match, nothing before it is sent.
 */
function withValidRaw(history: Message[], rawKey: string): Message[] {
  const lastInvalid = history.findLastIndex((m) => m.role === "assistant" && hasRaw(m) && m.rawKey !== rawKey);
  return history.map((message, i) => {
    if (message.role !== "assistant" || i > lastInvalid) return message;
    const { raw: _, rawKey: __, ...neutral } = message;
    return neutral;
  });
}

/** Settles with the promise, or fails at once when the signal aborts. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new ProviderError("aborted", "Stopped."));
    if (signal.aborted) onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function redactDeep(value: unknown, clean: (text: string) => string): unknown {
  if (typeof value === "string") return clean(value);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, clean));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [clean(k), redactDeep(v, clean)]));
  }
  return value;
}
