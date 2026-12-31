/**
 * Signs in to a remote MCP server in the person's browser (OAuth 2.1 with PKCE).
 * The server names the place to sign in, so nothing here trusts what it says:
 * the person sees the address before it opens, and Khula itself talks only to
 * places that a stranger may send it to.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { type AddressInfo, isIP, type LookupFunction } from "node:net";
import {
  auth, type AuthProvider, type FetchLike, type OAuthClientProvider, type OAuthDiscoveryState, RegistrationRejectedError,
  type StoredOAuthClientInformation, type StoredOAuthTokens, UnauthorizedError,
} from "@modelcontextprotocol/client";
import { APP_NAME, CoreError } from "../../shared/protocol.ts";
import { isPublicAddress } from "../web/address.ts";
import { oneLine } from "./text.ts";

/** What is kept of a sign-in, encrypted like a key. */
export interface Grant {
  client: StoredOAuthClientInformation;
  tokens: StoredOAuthTokens;
  /** Where the tokens came from. They are renewed there and nowhere else. */
  discovery: OAuthDiscoveryState;
}

/** What a server said when it asked for a sign-in. */
export interface Challenge {
  resourceMetadataUrl?: URL;
  scope?: string;
}

const REQUEST_MS = 30_000;
const MAX_ANSWER = 512 * 1024;
const WAIT_MS = 10 * 60_000;
const failed = (message: string): CoreError => new CoreError("failed", message);

export function readGrant(text: string | undefined): Grant | null {
  try {
    const grant = JSON.parse(text ?? "null") as Grant | null;
    return grant && typeof grant.tokens?.access_token === "string" && typeof grant.client?.client_id === "string" && grant.discovery ? grant : null;
  } catch {
    return null;
  }
}

/** Decided by the name alone, since a stranger's DNS can say anything. */
function isLocalName({ hostname }: URL): boolean {
  const name = hostname.replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  return isIP(name) ? !isPublicAddress(name) : !name.includes(".") || /\.(localhost|local|internal|home\.arpa)$/.test(name);
}

/** For all requests of a sign-in. Follows no redirect, and adds nothing of the server's secret headers. */
export function signInFetch(server: URL, isPublic: (address: string) => boolean = isPublicAddress): FetchLike {
  const local = isLocalName(server);
  return async (input, init) => {
    const url = new URL(String(input));
    const free = url.origin === server.origin || local;
    const refused = failed(`The sign-in leads to ${oneLine(url.host, 100)}, which is on this computer or in its own network. A server on the internet has no business there, so nothing was sent.`);
    if (!free) {
      if (url.protocol !== "https:") throw failed(`The sign-in leads to ${oneLine(url.host, 100)} without encryption (https), so nothing was sent.`);
      if (isLocalName(url)) throw refused;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw failed("The sign-in leads to something that is not a web address.");
    // The addresses that are checked are the ones that are used.
    const checked: LookupFunction = (name, options, done) => {
      lookup(name, { ...options, all: true }, (error, found) => {
        if (error) return done(error, []);
        if (!free && !found.every(({ address }) => isPublic(address))) return done(refused, []);
        if (options.all) return done(null, found);
        done(null, found[0]!.address, found[0]!.family);
      });
    };
    const body = init?.body === undefined || init.body === null ? null : String(init.body);
    const headers = Object.fromEntries(new Headers(init?.headers));
    if (body !== null) {
      headers["content-type"] ??= init?.body instanceof URLSearchParams ? "application/x-www-form-urlencoded" : "application/json";
      headers["content-length"] = String(Buffer.byteLength(body));
    }
    return new Promise<Response>((resolve, reject) => {
      const send = url.protocol === "https:" ? httpsRequest : httpRequest;
      const request = send(url, { method: init?.method ?? "GET", headers, lookup: checked, agent: false, signal: AbortSignal.timeout(REQUEST_MS) }, (answer) => {
        const chunks: Buffer[] = [];
        let size = 0;
        answer.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          if ((size += chunk.length) > MAX_ANSWER) request.destroy(failed("The sign-in server sent far too much."));
        });
        answer.on("error", reject);
        answer.on("end", () => {
          const status = answer.statusCode ?? 502;
          const type = answer.headers["content-type"];
          resolve(new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status: status < 200 ? 502 : status, headers: type ? { "content-type": type } : {} }));
        });
      });
      request.on("error", reject);
      request.end(body ?? undefined);
    });
  };
}

abstract class Provider implements OAuthClientProvider {
  client: StoredOAuthClientInformation | undefined;
  granted: StoredOAuthTokens | undefined;
  discovery: OAuthDiscoveryState | undefined;
  readonly sdkLogger = {};
  abstract readonly redirectUrl: string;
  get clientMetadata() {
    return {
      client_name: APP_NAME, client_uri: "https://github.com/Kunal650/khula-ide", redirect_uris: [this.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none",
    };
  }
  clientInformation(): StoredOAuthClientInformation | undefined { return this.client; }
  saveClientInformation(client: StoredOAuthClientInformation): void { this.client = client; }
  tokens(): StoredOAuthTokens | undefined { return this.granted; }
  saveTokens(tokens: StoredOAuthTokens): void { this.granted = tokens; }
  discoveryState(): OAuthDiscoveryState | undefined { return this.discovery; }
  saveDiscoveryState(state: OAuthDiscoveryState): void { this.discovery = state; }
  abstract saveCodeVerifier(verifier: string): void;
  abstract codeVerifier(): string;
  abstract redirectToAuthorization(url: URL): void;
}

class SigningIn extends Provider {
  readonly redirectUrl: string;
  readonly #state = randomBytes(32).toString("base64url");
  #verifier = "";
  page: URL | null = null;

  constructor(redirectUrl: string) {
    super();
    this.redirectUrl = redirectUrl;
  }

  state(): string { return this.#state; }
  isState(given: string | null): boolean {
    const digest = (text: string) => createHash("sha256").update(text).digest();
    return given !== null && timingSafeEqual(digest(given), digest(this.#state));
  }
  saveCodeVerifier(verifier: string): void { this.#verifier = verifier; }
  codeVerifier(): string { return this.#verifier; }
  redirectToAuthorization(url: URL): void { this.page = url; }
}

/** Finds out where to sign in. `done` settles when the person has come back from there, or never will. */
export async function beginSignIn(options: {
  serverUrl: string; challenge: Challenge; signal: AbortSignal; fetchFn?: FetchLike;
}): Promise<{ page: URL; done: Promise<Grant> }> {
  const { serverUrl, challenge } = options;
  const server = new URL(serverUrl);
  const fetchFn = options.fetchFn ?? signInFetch(server);
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(WAIT_MS)]);
  const callback = await listen(signal);
  const provider = new SigningIn(callback.address);
  try {
    await auth(provider, { serverUrl, fetchFn, ...challenge });
    signal.throwIfAborted();
    const { page } = provider;
    if (!page) throw failed("The server did not say where to sign in.");
    if (page.protocol !== "https:" && !(page.protocol === "http:" && isLocalName(server) && isLocalName(page))) throw failed("The sign-in page has no encrypted address (https), so it is not opened.");
    if (page.username || page.password) throw failed("The address of the sign-in page holds a user name, which can make it look like another site. It is not opened.");
    const done = callback.answer((given) => provider.isState(given)).then(async ({ code, iss }) => {
      await auth(provider, { serverUrl, fetchFn, authorizationCode: code, ...(iss !== null && { iss }) }).catch((error: unknown) => { throw explained(error); });
      const { client, granted: tokens, discovery } = provider;
      if (!client || !tokens || !discovery) throw failed("The sign-in server gave no access token.");
      return { client, tokens, discovery };
    }).finally(() => callback.close());
    done.catch(() => {}); // Whoever asked may not be waiting for it yet.
    return { page, done };
  } catch (error) {
    callback.close();
    throw explained(error);
  }
}

function explained(error: unknown): Error {
  if (error instanceof CoreError) return error;
  for (let cause = error, depth = 0; cause instanceof Error && depth < 5; cause = cause.cause, depth++) if (cause instanceof CoreError) return cause;
  const text = error instanceof Error ? oneLine(error.message, 300) : "";
  if (error instanceof RegistrationRejectedError || /dynamic client registration/i.test(text)) {
    return failed("This server's sign-in only knows apps that its owner has registered, and Khula is not one of them. If the service gives out access tokens, add one as a secret header instead.");
  }
  return failed(`The sign-in did not work: ${text || "the server's answers cannot be used."}`);
}

interface Answer {
  code: string;
  iss: string | null;
}

/** Waits on this computer for the browser to come back. Only the answer to our own question counts. */
async function listen(signal: AbortSignal): Promise<{ address: string; answer(isState: (given: string | null) => boolean): Promise<Answer>; close(): void }> {
  const result = Promise.withResolvers<Answer>();
  result.promise.catch(() => {});
  let isOurs: (given: string | null) => boolean = () => false;
  let host = "";
  const http = createServer((request, response) => {
    const page = (status: number, text: string): void => {
      response.writeHead(status, {
        "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'", "referrer-policy": "no-referrer", "cache-control": "no-store", connection: "close",
      });
      response.end(`<!doctype html><meta charset="utf-8"><title>${APP_NAME}</title><p>${text}</p>`);
    };
    const url = URL.canParse(request.url ?? "", `http://${host}`) ? new URL(request.url ?? "", `http://${host}`) : null;
    if (request.method !== "GET" || request.headers.host !== host || url?.pathname !== "/callback") return page(404, "Not found.");
    // Any page can send the browser here, so a wrong one must not end the wait either.
    if (!isOurs(url.searchParams.get("state"))) return page(400, `This does not belong to a sign-in that ${APP_NAME} waits for.`);
    const code = url.searchParams.get("code");
    if (code) {
      result.resolve({ code, iss: url.searchParams.get("iss") });
      return page(200, `You can close this page and go back to ${APP_NAME}.`);
    }
    const why = url.searchParams.get("error");
    result.reject(failed(why === "access_denied" ? "The sign-in was refused or cancelled." : `The sign-in page reported an error${why ? `: ${oneLine(why, 100)}` : "."}`));
    page(200, `The sign-in did not work. Go back to ${APP_NAME} to see why.`);
  });
  const stop = (): void => result.reject(signal.reason instanceof CoreError ? signal.reason : failed("Nobody signed in, so the wait has ended."));
  signal.addEventListener("abort", stop, { once: true });
  await new Promise<void>((resolve, reject) => http.once("error", reject).listen(0, "127.0.0.1", resolve));
  host = `127.0.0.1:${(http.address() as AddressInfo).port}`;
  http.unref();
  if (signal.aborted) stop();
  return {
    address: `http://${host}/callback`,
    answer: (isState) => { isOurs = isState; return result.promise; },
    close: () => {
      signal.removeEventListener("abort", stop);
      http.close();
      setTimeout(() => http.closeAllConnections(), 1_000).unref();
    },
  };
}

/** Uses a sign-in that is there, and renews it where it came from. Never starts a new one by itself. */
class Renewing extends Provider {
  readonly redirectUrl = "http://127.0.0.1/callback";
  constructor({ client, tokens, discovery }: Grant) {
    super();
    [this.client, this.granted, this.discovery] = [client, tokens, discovery];
  }
  override saveClientInformation(): void { throw new UnauthorizedError("Sign in again."); }
  invalidateCredentials(scope: string): void {
    if (scope === "all" || scope === "tokens") this.granted = undefined;
    if (scope === "all" || scope === "client") throw new UnauthorizedError("Sign in again.");
  }
  saveCodeVerifier(): void {}
  codeVerifier(): string { return ""; }
  redirectToAuthorization(): void { throw new UnauthorizedError("Sign in again."); }
}

export function useGrant(options: { grant: Grant; serverUrl: string; save: (grant: Grant) => Promise<void>; fetchFn?: FetchLike }): AuthProvider {
  const { serverUrl, save } = options;
  const provider = new Renewing(options.grant);
  const fetchFn = options.fetchFn ?? signInFetch(new URL(serverUrl));
  let renewing: Promise<void> | null = null;
  const renew = async (): Promise<void> => {
    try {
      if (await auth(provider, { serverUrl, fetchFn }) !== "AUTHORIZED") throw new UnauthorizedError("Sign in again.");
    } catch (error) {
      throw error instanceof UnauthorizedError ? error : new UnauthorizedError(explained(error).message);
    }
    const { client, granted: tokens, discovery } = provider;
    if (client && tokens && discovery) await save({ client, tokens, discovery });
  };
  return {
    token: async () => provider.granted?.access_token,
    // Several requests can fail at once, and a token can often be renewed only once.
    onUnauthorized: () => (renewing ??= renew().finally(() => { renewing = null; })),
  };
}
