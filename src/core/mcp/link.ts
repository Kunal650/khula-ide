import type { Transport } from "@modelcontextprotocol/client";

/** The largest message a server may send, in bytes. */
export const MAX_MESSAGE = 8 * 1024 * 1024;

/** What the connection needs from a local program or a remote address. */
export interface ServerLink {
  transport: Transport;
  /** The end of what a local program wrote to stderr. Untrusted. */
  stderr(): string;
  /** Why the link ended or could not start, once that is known. In Khula's own words. */
  ending(): string | null;
  /** Ends the link and, for a local server, everything it started. */
  stop(): Promise<void>;
}
