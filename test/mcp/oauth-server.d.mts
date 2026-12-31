import type { TestHttpServer } from "./http-server.mjs";
export interface TestOAuthServer {
  origin: string;
  requests: { method: string; path: string; headers: Record<string, string>; body: string }[];
  refresh: string;
  registers: boolean;
  refuses: boolean;
  /** Pretends to be another issuer. */
  iss: string | null;
  close(): Promise<void>;
}
export function startOAuthServer(mcp: TestHttpServer): Promise<TestOAuthServer>;
