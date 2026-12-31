import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import { CoreError, type EventFrame, type ResponseFrame } from "../shared/protocol.ts";
import type { Client, ClientHub } from "./clients.ts";
import type { Core } from "./core.ts";
import { reply, securityHeaders, serveStatic } from "./static.ts";

const HOST = "127.0.0.1";
/** A 5 MB file grows when it is escaped as JSON. */
const MAX_MESSAGE = 32 * 1024 * 1024;
const CONGESTED_BYTES = 1024 * 1024;
/** A client this far behind has stopped reading. */
const LOST_BYTES = 256 * 1024 * 1024;
const POLICY_VIOLATION = 1008;

export interface ServerOptions {
  core: Core;
  hub: ClientHub;
  /** Folder with the built window. */
  uiDir: string;
  /** 0 picks a free one. */
  port?: number;
  token?: string;
  authTimeoutMs?: number;
  /** Removes secrets from an error message. */
  redact?: (text: string) => string;
}

export interface RunningServer {
  origin: string;
  port: number;
  token: string;
  /** The address for the user. The part after # is never sent over the network. */
  url: string;
  close(): Promise<void>;
}

export async function startServer(options: ServerOptions): Promise<RunningServer> {
  const token = options.token ?? randomBytes(32).toString("base64url");
  let origin = "";

  /** Refuses other sites, and names that were made to point at this machine. */
  const isOwn = (req: IncomingMessage, needsOrigin: boolean): boolean =>
    `http://${req.headers.host}` === origin &&
    (req.headers.origin === undefined ? !needsOrigin : req.headers.origin === origin);

  const http = createServer((req, res) => {
    for (const [name, value] of Object.entries(securityHeaders(origin))) res.setHeader(name, value);
    if (!isOwn(req, false)) return reply(res, 403, "Forbidden");
    if (!existsSync(path.join(options.uiDir, "index.html"))) {
      return reply(res, 503, "The window has not been built. Run: npm run build");
    }
    serveStatic(options.uiDir, req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else reply(res, 500, "Internal error");
    });
  });

  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE, perMessageDeflate: false });
  http.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    const status = !isOwn(req, true) ? "403 Forbidden" : req.url !== "/ws" ? "404 Not Found" : null;
    if (status) return void socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    sockets.handleUpgrade(req, socket, head, (ws) => connect(ws, token, options));
  });

  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(options.port ?? 0, HOST, () => {
      http.off("error", reject);
      resolve();
    });
  });
  const { port } = http.address() as AddressInfo;
  origin = `http://${HOST}:${port}`;

  return {
    origin,
    port,
    token,
    url: `${origin}/#token=${token}`,
    async close() {
      const closed = new Promise<void>((resolve) => http.close(() => resolve()));
      for (const ws of sockets.clients) {
        ws.close(1001, "Khula is closing");
        setTimeout(() => ws.terminate(), 300).unref();
      }
      http.closeIdleConnections();
      setTimeout(() => http.closeAllConnections(), 500).unref();
      await closed;
    },
  };
}

function connect(ws: WebSocket, token: string, options: ServerOptions): void {
  const { core, hub } = options;
  let client: Client | null = null;
  const timer = setTimeout(() => ws.close(POLICY_VIOLATION, "No token"), options.authTimeoutMs ?? 5_000);

  const sendFrame = (frame: ResponseFrame | EventFrame | { event: "ready"; data: null }): void => {
    if (ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount > LOST_BYTES) return ws.terminate();
    ws.send(JSON.stringify(frame));
  };

  ws.on("error", () => ws.terminate());
  ws.on("close", () => {
    clearTimeout(timer);
    if (!client) return;
    hub.clients.delete(client);
    core.clientLeft(client);
  });
  ws.on("message", (data, isBinary) => {
    const message = isBinary ? undefined : parseObject(data);
    if (client) {
      if (message && Number.isSafeInteger(message.id)) return void answer(message, client);
      return ws.close(POLICY_VIOLATION, "Invalid message");
    }
    clearTimeout(timer);
    if (typeof message?.token !== "string" || !sameToken(message.token, token)) {
      return ws.close(POLICY_VIOLATION, "Wrong token");
    }
    client = {
      send: (event, data) => sendFrame({ event, data }),
      congested: () => ws.bufferedAmount > CONGESTED_BYTES,
      get closed() { return ws.readyState !== ws.OPEN; },
    };
    hub.clients.add(client);
    sendFrame({ event: "ready", data: null });
  });

  async function answer(message: Record<string, unknown>, from: Client): Promise<void> {
    const id = message.id as number;
    try {
      if (typeof message.method !== "string") throw new CoreError("bad-request", "Unknown method.");
      sendFrame({ id, ok: true, result: await core.call(message.method, message.params, from) });
    } catch (error) {
      const code = error instanceof CoreError ? error.code : "failed";
      const text = error instanceof Error && error.message ? error.message : "Something went wrong.";
      sendFrame({ id, ok: false, error: { code, message: options.redact?.(text) ?? text } });
    }
  }
}

function parseObject(data: RawData): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(data.toString());
    return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** Compares hashes, so that neither the time nor the length tells anything. */
function sameToken(given: string, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(given), digest(expected));
}
