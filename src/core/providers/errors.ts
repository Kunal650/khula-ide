import { ProviderError } from "./types.ts";

/** Replaces the given secrets, and anything shaped like an API key. */
export function redact(text: string, secrets: Iterable<string | undefined>): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.replaceAll(secret, "[redacted]");
  }
  return out.replace(/\b(sk-|AIza|AQ\.)[A-Za-z0-9_-]{12,}/g, "[redacted]");
}

/** A URL without user name, password, query or fragment. */
export function publicUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`.replace(/\/+$/, "");
  } catch {
    return "(invalid URL)";
  }
}

// Vendors give a context overflow no type of its own, only a message.
const OVERFLOW =
  /prompt is too long|context[ _](length|window|size)|maximum context|exceeds?.{0,40}context|too many (input )?tokens/i;

export interface HttpFailure {
  status: number;
  message: string;
  who: string;
  key: string | undefined;
}

export function fromStatus({ status, message, who, key }: HttpFailure): ProviderError {
  // The text of an authentication error may quote part of the key: leave it out.
  if (status === 401) {
    return new ProviderError("bad-key", `${who} did not accept the API key. Check it in Settings.`);
  }
  const detail = redact(message, [key]).slice(0, 600);
  if (status === 403) {
    return new ProviderError("bad-key", `${who} refused access for this API key: ${detail}`);
  }
  if (status === 429) {
    return new ProviderError("rate-limit", `${who} is limiting requests right now. Wait a moment and try again. ${detail}`);
  }
  if ((status === 400 || status === 413 || status === 422) && OVERFLOW.test(message)) {
    return new ProviderError("overflow", `The conversation is too long for this model: ${detail}`);
  }
  if (status >= 500) {
    return new ProviderError("server", `${who} had a problem (${status}). Try again shortly. ${detail}`);
  }
  if (status === 404) {
    return new ProviderError("bad-request", `${who} does not know this model or address: ${detail}`);
  }
  return new ProviderError("bad-request", `${who} rejected the request (${status}): ${detail}`);
}

export function isOverflowText(message: string): boolean {
  return OVERFLOW.test(message);
}
