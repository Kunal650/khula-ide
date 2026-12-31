/** A remote MCP server, reached over streamable HTTP. */
import { type AuthProvider, extractWWWAuthenticateParams, type FetchLike, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { MAX_MESSAGE, type ServerLink } from "./link.ts";
import type { Challenge } from "./oauth.ts";

const GOODBYE_MS = 400;
/** A stream that lasted this long was a normal one, and is opened again soon. */
const LONG_STREAM_MS = 60_000;

/**
 * The SDK follows a redirect only within the origin, so the headers, which
 * hold the secrets, never reach another one.
 */
export function remoteServer(options: {
  url: string; headers: Record<string, string>;
  /** Of a sign-in in the browser. */
  auth: AuthProvider | null;
  /** The server asks for a sign-in, and may say where. */
  onChallenge: (challenge: Challenge) => void;
}): ServerLink {
  let ending: string | null = null;
  let reopened = 0;
  let quick = 0;
  const transport = new StreamableHTTPClientTransport(new URL(options.url), {
    ...(options.auth && { authProvider: options.auth }),
    requestInit: { headers: options.headers },
    redirectPolicy: "same-origin",
    onInsufficientScope: "throw",
    fetch: limited(() => {
      ending ??= "The server sent a message that is too large.";
      void stop();
    }, options.onChallenge),
    // The server may ask for any delay, even none at all.
    reconnectionScheduler: (reconnect, delay) => {
      quick = Date.now() - reopened < LONG_STREAM_MS ? quick + 1 : 0;
      const wait = Math.min(LONG_STREAM_MS, Math.max(delay, 1_000 * 2 ** Math.min(quick, 6)));
      const timer = setTimeout(() => { reopened = Date.now(); reconnect(); }, wait);
      timer.unref();
      return () => clearTimeout(timer);
    },
  });
  let stopping: Promise<void> | null = null;
  const stop = (): Promise<void> => (stopping ??= (async () => {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      transport.terminateSession().catch(() => {}),
      new Promise((done) => { timer = setTimeout(done, GOODBYE_MS); }),
    ]);
    clearTimeout(timer);
    await transport.close().catch(() => {});
  })());
  return { transport, stderr: () => "", ending: () => ending, stop };
}

/** fetch() whose answers cannot fill the memory: one body, or one event of a stream, has a limit. */
function limited(onTooLarge: () => void, onChallenge: (challenge: Challenge) => void): FetchLike {
  return async (url, init) => {
    const response = await fetch(url, init);
    if (response.status === 401) {
      const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response);
      onChallenge({ ...(resourceMetadataUrl && { resourceMetadataUrl }), ...(scope && { scope }) });
    }
    if (!response.body) return response;
    const isStream = response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream") ?? false;
    let size = 0;
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > MAX_MESSAGE) {
          controller.error(new Error("The answer is too large."));
          onTooLarge();
          return;
        }
        if (isStream) {
          const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          const end = Math.max(bytes.lastIndexOf("\n\n"), bytes.lastIndexOf("\r\n\r\n"), bytes.lastIndexOf("\r\r"));
          if (end >= 0) size = bytes.length - end;
        }
        controller.enqueue(chunk);
      },
    }));
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}
