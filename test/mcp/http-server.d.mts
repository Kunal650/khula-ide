import type { ServerResponse } from "node:http";
export interface TestHttpServer {
  mode: string;
  requests: { method: string; url: string; headers: Record<string, string>; message: any }[];
  sessions: Set<string>;
  streams: Set<ServerResponse>;
  tools: string[];
  url: string;
  origin: string;
  redirectTo: string;
  token: string;
  challenge: string;
  changeTools(names: string[]): void;
  close(): Promise<void>;
}
export function startHttpServer(mode?: string): Promise<TestHttpServer>;
