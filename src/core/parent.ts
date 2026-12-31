import type { ProviderId } from "../shared/protocol.ts";
import type { PersistKey, StoredKeys } from "./secrets.ts";

/** Messages between the desktop app's main process and the core it starts. */
export type ToCore =
  | {
      type: "init";
      keys: StoredKeys;
      /** Whether the app can store keys encrypted on this system. */
      canPersist: boolean;
      folder: string | null;
      /** After a crash: the same address, so that the window can reconnect. */
      resume: { port: number; token: string } | null;
    }
  | { type: "key-saved"; request: number; persisted: boolean }
  | { type: "shutdown" };
export type FromCore =
  | { type: "ready"; origin: string; port: number; token: string; url: string }
  | { type: "save-key"; request: number; provider: ProviderId; key: string }
  | { type: "project"; root: string };

/** The part of Electron's process.parentPort that is used here. */
interface ParentPort {
  on(event: "message", listener: (event: { data: unknown }) => void): void;
  postMessage(message: unknown): void;
}

export type InitMessage = Extract<ToCore, { type: "init" }>;

export class ParentLink {
  readonly #port: ParentPort;
  readonly #waiting = new Map<number, (persisted: boolean) => void>();
  #requests = 0;
  readonly init: Promise<InitMessage>;
  onShutdown: () => void = () => {};

  constructor(port: ParentPort) {
    this.#port = port;
    this.init = new Promise((resolve) => {
      port.on("message", ({ data }) => {
        const message = data as ToCore;
        if (message.type === "init") resolve(message);
        else if (message.type === "shutdown") this.onShutdown();
        else {
          this.#waiting.get(message.request)?.(message.persisted);
          this.#waiting.delete(message.request);
        }
      });
    });
  }

  send(message: FromCore): void {
    this.#port.postMessage(message);
  }

  readonly saveKey: PersistKey = (provider, key) => new Promise((resolve) => {
    const request = ++this.#requests;
    this.#waiting.set(request, resolve);
    this.send({ type: "save-key", request, provider, key });
  });
}

/** The link to the desktop app, or null when Khula runs on its own. */
export function connectParent(): ParentLink | null {
  const port = (process as unknown as { parentPort?: ParentPort }).parentPort;
  return port ? new ParentLink(port) : null;
}
