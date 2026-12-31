import { readFile, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { isInside } from "./workspace/index.ts";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
};

/**
 * No script from anywhere but this server, and no connection to anywhere else:
 * text from a model or a project must not be able to send data out through the
 * window. Monaco needs inline styles, and workers from blob URLs.
 */
export function securityHeaders(origin: string): Record<string, string> {
  const csp = [
    "default-src 'none'",
    "script-src 'self'",
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src 'self' ${origin.replace(/^http/, "ws")}`,
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ];
  return {
    "Content-Security-Policy": csp.join("; "),
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Cache-Control": "no-cache",
  };
}

export function reply(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" }).end(`${message}\n`);
}

/** Serves the built window. Anything that is not a file inside `dir` is a 404. */
export async function serveStatic(dir: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== "GET" && req.method !== "HEAD") return reply(res, 405, "Method not allowed");
  const file = await locate(dir, (req.url ?? "/").split(/[?#]/, 1)[0]!);
  if (!file) return reply(res, 404, "Not found");
  const body = await readFile(file);
  res.writeHead(200, {
    "Content-Type": TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream",
    "Content-Length": body.length,
  });
  res.end(req.method === "HEAD" ? undefined : body);
}

async function locate(dir: string, urlPath: string): Promise<string | null> {
  try {
    const decoded = decodeURIComponent(urlPath);
    if (!decoded.startsWith("/") || /[\0\\:]/.test(decoded)) return null;
    const base = await realpath(dir);
    const file = await realpath(path.join(base, decoded === "/" ? "index.html" : decoded));
    return isInside(base, file) && (await stat(file)).isFile() ? file : null;
  } catch {
    return null;
  }
}
