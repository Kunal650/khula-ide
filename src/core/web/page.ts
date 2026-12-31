/** Reads one web page as text. Sends no cookies, and nothing but the address. */
import { lookup } from "node:dns";
import { type IncomingMessage, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import type { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { CoreError } from "../../shared/protocol.ts";
import { isPublicAddress, isSameSite, LOCAL, parseWebUrl } from "./address.ts";
import { htmlToText } from "./html.ts";

const TIMEOUT_MS = 30_000;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const TEXT = /^(text\/|application\/([a-z0-9.+-]*\+)?(json|xml|yaml|toml|javascript|x-ndjson)\b)/;

export interface PageOptions {
  signal: AbortSignal;
  /** Asked before a redirect within the same site is followed. */
  mayFollow: (url: URL) => boolean;
  /** For tests, which have no server on the internet. */
  isPublic?: (address: string) => boolean;
}

export interface WebPage {
  /** After redirects. */
  url: string;
  status: number;
  title: string;
  text: string;
  /** The page is larger than what Khula reads. */
  cut: boolean;
  /** Set when the address leads to another site, which was not opened. */
  movedTo?: string;
}

const failed = (message: string): CoreError => new CoreError("failed", message);

/** `url` comes from parseWebUrl. */
export async function readPage(url: URL, options: PageOptions): Promise<WebPage> {
  const late = AbortSignal.timeout(TIMEOUT_MS);
  const signal = AbortSignal.any([options.signal, late]);
  try {
    for (let hops = 0; ; hops++) {
      const response = await get(url, signal, options.isPublic ?? isPublicAddress);
      try {
        const status = response.statusCode ?? 0;
        const { location } = response.headers;
        if (status < 300 || status > 399 || !location) return await pageOf(url, status, response, signal);
        const next = parseWebUrl(new URL(location, url).href);
        if (!isSameSite(url, next) || !options.mayFollow(next)) {
          return { url: url.href, status, title: "", text: "", cut: false, movedTo: next.href };
        }
        if (hops >= MAX_REDIRECTS) throw failed("The address leads from one page to the next without end.");
        url = next;
      } finally {
        response.destroy();
      }
    }
  } catch (error) {
    if (options.signal.aborted) throw options.signal.reason;
    if (late.aborted) throw failed(`${url.host} did not answer in time.`);
    if (error instanceof CoreError) throw error;
    const code = (error as NodeJS.ErrnoException).code ?? "";
    throw failed(code === "ENOTFOUND" ? `There is no server named ${url.hostname}, or this computer is offline.`
      : /CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO/.test(code) ? `${url.host} could not prove who it is (${code}), so the page was not read.`
      : `${url.host} could not be reached${/^[A-Z_]+$/.test(code) ? ` (${code})` : ""}.`);
  }
}

function get(url: URL, signal: AbortSignal, isPublic: (address: string) => boolean): Promise<IncomingMessage> {
  // The addresses that are checked are the ones that are used, so a second answer of the DNS changes nothing.
  const checked: LookupFunction = (name, options, done) => {
    lookup(name, { ...options, all: true }, (error, found) => {
      if (error) return done(error, []);
      if (found.length === 0 || !found.every(({ address }) => isPublic(address))) return done(new CoreError("bad-request", LOCAL), []);
      if (options.all) return done(null, found);
      done(null, found[0]!.address, found[0]!.family);
    });
  };
  return new Promise((resolve, reject) => {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    send(url, {
      signal, agent: false, lookup: checked, maxHeaderSize: 32 * 1024,
      headers: { "user-agent": "Khula", accept: "text/html, text/markdown, text/plain, application/json;q=0.9, */*;q=0.1", "accept-encoding": "gzip, br, deflate" },
    }, resolve).on("error", reject).end();
  });
}

async function pageOf(url: URL, status: number, response: IncomingMessage, signal: AbortSignal): Promise<WebPage> {
  const type = (response.headers["content-type"] ?? "text/plain").toLowerCase();
  if (!TEXT.test(type) && !/^application\/xhtml/.test(type)) {
    throw failed(`${url.href} is not text (${type.replace(/[^a-z0-9/+.-].*$/, "").slice(0, 80)}), so it was not read.`);
  }
  const { bytes, cut } = await read(decoded(response), signal);
  const raw = decode(bytes, type);
  const html = /^(text\/html|application\/xhtml)/.test(type) || (type.startsWith("text/plain") && /^\s*<!doctype html/i.test(raw));
  const { title, text, cut: unread } = html ? htmlToText(raw, url) : { title: "", text: raw, cut: false };
  return { url: url.href, status, title, text: clean(text), cut: cut || unread };
}

function decoded(response: IncomingMessage): Readable {
  const how = response.headers["content-encoding"]?.trim().toLowerCase();
  const through = { gzip: createGunzip, "x-gzip": createGunzip, br: createBrotliDecompress, deflate: createInflate }[how ?? ""];
  if (!through) {
    if (how && how !== "identity") throw failed("The page is packed in a way that Khula does not know.");
    return response;
  }
  const out = through();
  response.on("error", (error) => out.destroy(error));
  return response.pipe(out);
}

/** Counts after unpacking, so that a small answer cannot become a huge one. */
async function read(stream: Readable, signal: AbortSignal): Promise<{ bytes: Buffer; cut: boolean }> {
  const chunks: Buffer[] = [];
  let size = 0;
  const stop = (): void => void stream.destroy(new Error("Stopped."));
  signal.addEventListener("abort", stop, { once: true });
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > MAX_BYTES) return { bytes: Buffer.concat(chunks).subarray(0, MAX_BYTES), cut: true };
    }
    return { bytes: Buffer.concat(chunks), cut: false };
  } finally {
    signal.removeEventListener("abort", stop);
    stream.destroy();
  }
}

function decode(bytes: Buffer, type: string): string {
  const named = /charset=["']?([\w-]+)/.exec(type)?.[1] ?? /<meta[^>]{0,200}charset=["']?([\w-]+)/i.exec(bytes.subarray(0, 2048).toString("latin1"))?.[1];
  try {
    return new TextDecoder(named ?? "utf-8").decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

/** Control characters say nothing to a model and can hide text from people. */
const clean = (text: string): string => text
  // eslint-disable-next-line no-control-regex
  .replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]|[\u{e0000}-\u{e007f}]/gu, "").toWellFormed();
