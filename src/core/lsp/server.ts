import { type ChildProcess, type ChildProcessByStdio, spawn, type SpawnOptions } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import {
  CancellationTokenSource, createMessageConnection, ErrorCodes, LSPErrorCodes, type MessageConnection,
  ResponseError, StreamMessageReader, StreamMessageWriter,
} from "vscode-languageserver-protocol/node";
import { CoreError, type LanguageServerConfig, type LanguageServerId, type LanguageServerStatus } from "../../shared/protocol.ts";
import { endTree, running, signalGroup, startProgram, WINDOWS } from "../process-tree.ts";
import { isObj, list } from "./convert.ts";
import { findProgram, type Program, settingsFor } from "./programs.ts";
import { SizeGate } from "./size-gate.ts";
import type { Uris } from "./uris.ts";

export interface ServerLimits {
  startMs: number;
  /** Wait before the first restart; doubles each time. */
  restartMs: number;
  /** This many crashes within crashWindowMs, and the server stays off. */
  crashes: number;
  crashWindowMs: number;
  /** Least time between two starts because of changes on disk. */
  renewMs: number;
  /** After this many requests in a row without a sign of life, the server is replaced. */
  silentRequests: number;
  messageBytes: number;
  /** Unread text in front of a server that no longer reads. */
  backlog: number;
}

export const SERVER_LIMITS: ServerLimits = {
  startMs: 30_000, restartMs: 500, crashes: 5, crashWindowMs: 180_000, renewMs: 10_000, silentRequests: 3,
  messageBytes: 64 * 1024 * 1024, backlog: 32 * 1024 * 1024,
};

export interface ServerOptions {
  id: LanguageServerId;
  /** For one that the person added. */
  own?: LanguageServerConfig;
  root: string;
  uris: Uris;
  childEnv: () => NodeJS.ProcessEnv;
  limits: ServerLimits;
  /** Replaced in tests. */
  find?: (id: LanguageServerId) => Promise<Program>;
  onStatus: (status: LanguageServerStatus) => void;
  /** The server is new and knows no documents yet. Runs before any waiting request. */
  onReady: () => void;
  onDiagnostics: (params: unknown) => void;
  /** The server says that diagnostics it gave earlier may be out of date. */
  onRefresh: () => void;
}

/** One process, from start to end. */
interface Session {
  child: ChildProcess;
  kill: () => void;
  connection: MessageConnection;
  end: (reason: string) => void;
  /** Grows with everything that the server sends. */
  heard: number;
  silent: number;
  backlog: number;
  triggers: Set<string>;
  resolves: boolean;
  formats: boolean;
  /** Names of registrations for diagnostics on request; the first is from its capabilities. */
  pulls: Set<string>;
}

const TITLES = new Map([["typescript", "TypeScript"], ["python", "Python"]]);
export const titleOf = (id: LanguageServerId): string => TITLES.get(id) ?? id;

/** Errors that mean "ask again later", not that something is wrong. */
const PASSING = new Set<number>([LSPErrorCodes.RequestCancelled, LSPErrorCodes.ContentModified, LSPErrorCodes.ServerCancelled]);

/** Keeps one language server running, and talks to it. */
export class LanguageServer {
  readonly #options: ServerOptions;
  #status: LanguageServerStatus;
  #session: Session | null = null;
  #ready = Promise.withResolvers<Session>();
  /** Changes with every start and stop, so that late news of an old process is ignored. */
  #turn = 0;
  #crashes: number[] = [];
  #startedAt = 0;
  #timer: NodeJS.Timeout | null = null;

  constructor(options: ServerOptions) {
    this.#options = options;
    this.#status = { server: options.id, state: "off" };
    this.#ready.promise.catch(() => {});
  }

  get status(): LanguageServerStatus {
    return this.#status;
  }

  get ready(): boolean {
    return this.#status.state === "ready";
  }

  /** Whether diagnostics must be asked for. */
  get pulls(): boolean {
    return (this.#session?.pulls.size ?? 0) > 0;
  }

  get resolves(): boolean {
    return this.#session?.resolves ?? false;
  }

  get formats(): boolean {
    return this.#session?.formats ?? false;
  }

  isTrigger(character: string): boolean {
    return this.#session?.triggers.has(character) ?? false;
  }

  /** False when it cannot run, or when `signal` ended the wait. */
  async untilReady(signal: AbortSignal): Promise<boolean> {
    return abortable(this.#ready.promise, signal).then(() => true, () => false);
  }

  /** Starts it when it is off. After it was given up, tries again when some time has passed. */
  start(): void {
    const { state } = this.#status;
    const last = this.#crashes.at(-1) ?? 0;
    if (state === "off") this.#crashes = [];
    else if (state !== "failed" || Date.now() - last < this.#options.limits.startMs) return;
    void this.#run();
  }

  /** For when so much changed on disk that telling the server about it makes no sense. */
  restart(): void {
    if (this.#status.state !== "ready" || this.#timer) return;
    // Not all the time during a long installation.
    this.#later(Math.max(500, this.#startedAt + this.#options.limits.renewMs - Date.now()));
  }

  stop(): void {
    this.#turn++;
    this.#clear();
    this.#ready.reject(new CoreError("failed", `${titleOf(this.#options.id)} support was stopped.`));
    this.#renewReady();
    this.#set("off");
  }

  /** Does nothing before the server is ready: onReady brings it up to date. */
  notify(method: string, params: object, size = 0): void {
    const session = this.#session;
    if (!session || !this.ready) return;
    session.backlog += size;
    if (session.backlog > this.#options.limits.backlog) return session.end("It stopped reading.");
    session.connection.sendNotification(method, params).then(() => { session.backlog -= size; }, () => {});
  }

  /**
   * Null when the server or `signal` gave the question up. Fails with a CoreError
   * when there is no answer in time, whatever state the server is in.
   */
  async request(method: string, params: object, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const deadline = AbortSignal.timeout(timeoutMs);
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const cancel = new CancellationTokenSource();
    let session: Session | undefined;
    let heard = 0;
    try {
      session = await abortable(this.#ready.promise, stop);
      heard = session.heard;
      const answer = await abortable(session.connection.sendRequest(method, params, cancel.token), stop);
      session.silent = 0;
      return answer;
    } catch (error) {
      cancel.cancel();
      if (signal?.aborted) return null;
      if (deadline.aborted) {
        if (session && session.heard === heard && ++session.silent >= this.#options.limits.silentRequests) {
          session.end("It stopped answering.");
        }
        throw new CoreError("failed", `${titleOf(this.#options.id)} support did not answer in time.`);
      }
      if (error instanceof CoreError) throw error;
      if (error instanceof ResponseError && PASSING.has(error.code)) return null;
      // What the server says about it is untrusted and rarely helps.
      throw new CoreError("failed", `${titleOf(this.#options.id)} support could not answer.`);
    }
  }

  #set(state: LanguageServerStatus["state"], message?: string): void {
    if (this.#status.state === state && this.#status.message === message) return;
    this.#status = { server: this.#options.id, state, ...(message && { message }) };
    this.#options.onStatus(this.#status);
  }

  #renewReady(): void {
    this.#ready = Promise.withResolvers();
    this.#ready.promise.catch(() => {});
  }

  /** Ends the process and what was planned. Language servers have nothing to save. */
  #clear(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    const session = this.#session;
    this.#session = null;
    if (!session) return;
    session.kill();
    session.connection.dispose(); // Also rejects the requests that are waiting.
  }

  #later(ms: number): void {
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#run();
    }, ms);
    this.#timer.unref();
  }

  async #run(): Promise<void> {
    const turn = ++this.#turn;
    this.#clear();
    // Waiting requests keep waiting through a restart; answered promises are of no more use.
    if (this.#status.state === "ready" || this.#status.state === "failed") this.#renewReady();
    this.#startedAt = Date.now();
    if (this.#status.state !== "starting") this.#set("starting"); // Keeps the reason of a crash.
    let program: Program;
    try {
      program = await (this.#options.find ?? ((id) => findProgram(id, this.#options.own)))(this.#options.id);
    } catch (error) {
      console.error(`${titleOf(this.#options.id)} support was not found:`, error);
      if (turn === this.#turn) this.#fail("It is not installed for this system.");
      return;
    }
    if (turn === this.#turn) this.#launch(turn, program);
  }

  #launch(turn: number, program: Program): void {
    const { root, limits, childEnv } = this.#options;
    const options = { cwd: root, env: { ...childEnv(), ...program.env }, stdio: ["pipe", "pipe", "ignore"] } satisfies SpawnOptions;
    const child = (program.own ? startProgram(program.command, program.args, options)
      : spawn(program.command, program.args, { ...options, windowsHide: true })) as ChildProcessByStdio<Writable, Readable, null>;
    const kill = (): void => {
      if (!program.own || child.pid === undefined) child.kill("SIGKILL");
      else if (!WINDOWS) signalGroup(child.pid, "SIGKILL");
      else if (running.has(child.pid)) void endTree(child.pid);
    };
    const gate = new SizeGate(limits.messageBytes);
    const connection = createMessageConnection(new StreamMessageReader(gate), new StreamMessageWriter(child.stdin));
    let over = false;
    const end = (reason: string): void => {
      if (over) return;
      over = true;
      kill();
      if (turn === this.#turn) this.#crashed(reason);
    };
    const session: Session = {
      child, kill, connection, end, heard: 0, silent: 0, backlog: 0, triggers: new Set(), resolves: false, formats: false, pulls: new Set(),
    };
    this.#session = session;

    child.on("error", (error: NodeJS.ErrnoException) => {
      if (!program.own || error.code !== "ENOENT" || turn !== this.#turn) return end("It could not be started.");
      // Trying again would not find it either.
      over = true;
      this.#clear();
      this.#fail(`The program "${program.command}" was not found. Check that it is installed. If it is not on your PATH, give its full path in Settings.`);
    });
    child.on("exit", (code, signal) => {
      if (program.own && child.pid !== undefined) {
        // What it leaves behind would be without a parent.
        if (!WINDOWS) signalGroup(child.pid, "SIGKILL");
        running.delete(child.pid);
      }
      end(`It ended unexpectedly (${signal ?? `code ${code}`}).`);
    });
    child.stdin.on("error", () => end("It closed its input."));
    child.stdout.on("error", () => end("Its output failed."));
    gate.on("error", (error) => end(error.message));
    child.stdout.on("data", () => { session.heard++; });
    child.stdout.pipe(gate);
    connection.onError(() => end("It sent a message that makes no sense."));
    // Its exit, which says more, normally follows at once.
    connection.onClose(() => setTimeout(() => end("It closed its output."), 200).unref());
    connection.onUnhandledNotification(() => {});
    connection.onNotification("textDocument/publishDiagnostics", (params: unknown) => {
      if (this.#session === session) this.#options.onDiagnostics(params);
    });
    connection.onRequest((method: string, params: unknown) => this.#answer(session, method, params));
    connection.listen();

    const slow = setTimeout(() => end("It did not start in time."), limits.startMs);
    slow.unref();
    connection.sendRequest("initialize", this.#hello()).then((result) => {
      if (this.#session !== session || over) return;
      const can = isObj(result) && isObj(result.capabilities) ? result.capabilities : {};
      if (isObj(can.completionProvider)) {
        const characters = list(can.completionProvider.triggerCharacters).filter((c) => typeof c === "string");
        session.triggers = new Set(characters);
        session.resolves = can.completionProvider.resolveProvider === true;
      }
      session.formats = Boolean(can.documentFormattingProvider);
      if (can.diagnosticProvider) session.pulls.add("");
      connection.sendNotification("initialized", {}).catch(() => {});
      this.#set("ready");
      this.#options.onReady();
      this.#ready.resolve(session);
    }).catch(() => end("It refused to start.")).finally(() => clearTimeout(slow));
  }

  #crashed(reason: string): void {
    const { limits } = this.#options;
    const wasReady = this.ready;
    this.#turn++;
    this.#clear();
    if (wasReady) this.#renewReady();
    const now = Date.now();
    this.#crashes = [...this.#crashes.filter((at) => now - at < limits.crashWindowMs), now];
    if (this.#crashes.length >= limits.crashes) return this.#fail(`${reason} It was restarted several times, so it stays off for now.`);
    this.#set("starting", `${reason} Starting it again.`);
    this.#later(limits.restartMs * 2 ** (this.#crashes.length - 1));
  }

  #fail(message: string): void {
    this.#crashes.push(Date.now());
    this.#set("failed", message);
    this.#ready.reject(new CoreError("failed", `${titleOf(this.#options.id)} support is off. ${message}`));
    this.#renewReady();
    // Requests that come from now on fail at once instead of waiting.
    this.#ready.reject(new CoreError("failed", `${titleOf(this.#options.id)} support is off. ${message}`));
  }

  /** Requests from the server. Each one gets an answer, or it may wait for it for ever. */
  #answer(session: Session, method: string, params: unknown): unknown {
    const input = isObj(params) ? params : {};
    switch (method) {
      case "workspace/configuration":
        return list(input.items).map((item) => settingsFor(isObj(item) ? item.section : undefined, this.#options.root));
      case "workspace/workspaceFolders":
        return this.#folders();
      case "client/registerCapability":
        for (const item of list(input.registrations)) {
          if (!isObj(item) || item.method !== "textDocument/diagnostic" || session.pulls.size > 100) continue;
          session.pulls.add(String(item.id));
          this.#options.onRefresh();
        }
        return null;
      case "client/unregisterCapability":
        // The misspelling is part of LSP.
        for (const item of list(input.unregisterations)) if (isObj(item)) session.pulls.delete(String(item.id));
        return null;
      case "workspace/diagnostic/refresh":
        this.#options.onRefresh();
        return null;
      case "workspace/applyEdit":
        return { applied: false, failureReason: "Khula does not let a language server change files." };
      case "window/showDocument":
        return { success: false };
      case "window/workDoneProgress/create":
      case "window/showMessageRequest":
        return null;
      default:
        if (method.startsWith("workspace/") && method.endsWith("/refresh")) return null;
        return new ResponseError(ErrorCodes.MethodNotFound, "Not supported.");
    }
  }

  #folders(): { uri: string; name: string }[] {
    return [{ uri: this.#options.uris.root, name: "project" }];
  }

  #hello(): object {
    const text = ["markdown", "plaintext"];
    return {
      processId: process.pid,
      clientInfo: { name: "Khula" },
      rootUri: this.#options.uris.root,
      workspaceFolders: this.#folders(),
      capabilities: {
        general: { positionEncodings: ["utf-16"] },
        window: { workDoneProgress: false },
        workspace: {
          configuration: true, workspaceFolders: true, applyEdit: false,
          workspaceEdit: { documentChanges: true },
          didChangeWatchedFiles: { dynamicRegistration: true },
          diagnostics: { refreshSupport: true },
        },
        textDocument: {
          synchronization: {},
          publishDiagnostics: {},
          diagnostic: { dynamicRegistration: true },
          hover: { contentFormat: text },
          definition: { linkSupport: true },
          references: {},
          rename: {},
          formatting: {},
          signatureHelp: {
            signatureInformation: { documentationFormat: text, parameterInformation: { labelOffsetSupport: true }, activeParameterSupport: true },
          },
          completion: {
            contextSupport: true,
            completionList: { itemDefaults: ["editRange", "insertTextFormat", "data"] },
            completionItem: {
              snippetSupport: true, insertReplaceSupport: true, labelDetailsSupport: true, documentationFormat: text,
              resolveSupport: { properties: ["documentation", "detail", "additionalTextEdits"] },
            },
          },
        },
      },
    };
  }
}

/** Stops waiting, not the work, when the signal says so. */
function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = (): void => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}
