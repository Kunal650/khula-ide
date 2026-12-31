/** The connection to the core: typed calls and events over one WebSocket. */
import { CoreError } from "../../shared/protocol.ts";
import type {
  EventFrame, EventName, Events, Method, Methods, ResponseFrame,
} from "../../shared/protocol.ts";
import { Emitter } from "./store.ts";

export type Connection =
  | { status: "no-token" }
  | { status: "connecting"; attempt: number }
  | { status: "ready" }
  /** `refused`: the core answers but closes before "ready", so the token is probably old. */
  | { status: "waiting"; attempt: number; retryAt: number; refused: boolean };

const TOKEN_KEY = "khula:token";
const MAX_DELAY_MS = 10_000;

/** Takes the token out of the address bar, where it could be copied or bookmarked. */
function takeToken(): string | null {
  const fromUrl = new URLSearchParams(location.hash.slice(1)).get("token");
  if (fromUrl) {
    history.replaceState(null, "", location.pathname + location.search);
    try { sessionStorage.setItem(TOKEN_KEY, fromUrl); } catch { /* kept in memory only */ }
    return fromUrl;
  }
  try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; }
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export class Rpc {
  readonly connection = new Emitter<Connection>();
  #token = takeToken();
  #socket: WebSocket | null = null;
  #ready = false;
  #refused = 0;
  #attempt = 0;
  #nextId = 1;
  #pending = new Map<number, Pending>();
  #events = new Map<string, Set<(data: never) => void>>();
  #retry: ReturnType<typeof setTimeout> | undefined;

  start(): void {
    window.addEventListener("hashchange", () => {
      if (!location.hash.includes("token=")) return;
      this.#token = takeToken();
      this.#refused = 0;
      this.retryNow();
    });
    this.#connect();
  }

  get ready(): boolean {
    return this.#ready;
  }

  retryNow(): void {
    clearTimeout(this.#retry);
    if (!this.#ready) this.#connect();
  }

  call<M extends Method>(method: M, params: Methods[M][0]): Promise<Methods[M][1]> {
    const socket = this.#socket;
    if (!this.#ready || !socket) {
      return Promise.reject(new CoreError("failed", "Not connected to the Khula core. Reconnecting…"));
    }
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }

  on<E extends EventName>(event: E, fn: (data: Events[E]) => void): void {
    let set = this.#events.get(event);
    if (!set) this.#events.set(event, (set = new Set()));
    set.add(fn as (data: never) => void);
  }

  #connect(): void {
    if (!this.#token) {
      this.connection.emit({ status: "no-token" });
      return;
    }
    this.connection.emit({ status: "connecting", attempt: this.#attempt });
    const old = this.#socket;
    this.#socket = null;
    old?.close();

    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const socket = new WebSocket(`${scheme}://${location.host}/ws`);
    let opened = false;
    this.#socket = socket;
    socket.onopen = () => {
      opened = true;
      socket.send(JSON.stringify({ token: this.#token }));
    };
    socket.onmessage = (message) => this.#receive(String(message.data));
    socket.onclose = () => {
      if (this.#socket !== socket) return;
      this.#socket = null;
      this.#refused = !this.#ready && opened ? this.#refused + 1 : 0;
      this.#ready = false;
      this.#failPending();
      const delay = Math.min(MAX_DELAY_MS, 400 * 2 ** this.#attempt) * (0.8 + Math.random() * 0.4);
      this.#attempt++;
      this.connection.emit({
        status: "waiting", attempt: this.#attempt, retryAt: Date.now() + delay, refused: this.#refused >= 2,
      });
      this.#retry = setTimeout(() => this.#connect(), delay);
    };
  }

  #receive(raw: string): void {
    let frame: ResponseFrame | EventFrame | { event: "ready" };
    try { frame = JSON.parse(raw); } catch { return; }
    if ("event" in frame) {
      if (frame.event === "ready") {
        this.#ready = true;
        this.#attempt = 0;
        this.#refused = 0;
        this.connection.emit({ status: "ready" });
        return;
      }
      for (const fn of this.#events.get(frame.event) ?? []) fn((frame as EventFrame).data as never);
      return;
    }
    const waiting = this.#pending.get(frame.id);
    if (!waiting) return;
    this.#pending.delete(frame.id);
    if (frame.ok) waiting.resolve(frame.result);
    else waiting.reject(new CoreError(frame.error.code, frame.error.message));
  }

  #failPending(): void {
    const error = new CoreError("failed", "The connection to the Khula core was lost.");
    for (const { reject } of this.#pending.values()) reject(error);
    this.#pending.clear();
  }
}

export const rpc = new Rpc();

export const errorCode = (error: unknown): string | undefined =>
  error instanceof CoreError ? error.code : undefined;

export const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
