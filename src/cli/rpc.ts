/** The same connection that the window uses, for a program without a page. */
import WebSocket from "ws";
import { CoreError, type EventFrame, type EventName, type Events, type Method, type Methods, type ResponseFrame } from "../shared/protocol.ts";

export interface Address {
  origin: string;
  token: string;
}

export interface Api {
  call<M extends Method>(method: M, ...params: Record<string, never> extends Methods[M][0] ? [params?: Methods[M][0]] : [params: Methods[M][0]]): Promise<Methods[M][1]>;
  on(listener: <E extends EventName>(event: E, data: Events[E]) => void): void;
  /** Resolves when the connection is gone. */
  readonly closed: Promise<void>;
  close(): void;
}

export async function connect({ origin, token }: Address): Promise<Api> {
  const socket = new WebSocket(`${origin.replace(/^http/, "ws")}/ws`, { origin, perMessageDeflate: false });
  const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const listeners: Parameters<Api["on"]>[0][] = [];
  const closed = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  let last = 0;
  socket.on("open", () => socket.send(JSON.stringify({ token })));
  socket.on("error", () => {}); // "close" follows.
  socket.on("close", () => {
    const gone = new Error("The connection to Khula's core ended.");
    ready.reject(gone);
    for (const { reject } of waiting.values()) reject(gone);
    waiting.clear();
    closed.resolve();
  });
  socket.on("message", (data) => {
    const frame = JSON.parse(String(data)) as ResponseFrame | EventFrame | { event: "ready"; data: null };
    if ("event" in frame) {
      if (frame.event === "ready") return ready.resolve();
      for (const listener of listeners) listener(frame.event, frame.data as never);
      return;
    }
    const call = waiting.get(frame.id);
    waiting.delete(frame.id);
    if (frame.ok) call?.resolve(frame.result);
    else call?.reject(new CoreError(frame.error.code, frame.error.message));
  });
  await ready.promise;
  return {
    call: (method, ...[params]) => new Promise((resolve, reject) => {
      if (socket.readyState !== socket.OPEN) return reject(new Error("The connection to Khula's core ended."));
      const id = ++last;
      waiting.set(id, { resolve: resolve as (value: unknown) => void, reject });
      socket.send(JSON.stringify({ id, method, params: params ?? {} }));
    }),
    on: (listener) => void listeners.push(listener),
    closed: closed.promise,
    close: () => socket.close(),
  };
}
