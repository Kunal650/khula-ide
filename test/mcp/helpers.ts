import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FetchLike } from "@modelcontextprotocol/client";
import { onTestFinished } from "vitest";
import { childEnv } from "../../src/core/child-env.ts";
import type { McpLimits } from "../../src/core/mcp/connection.ts";
import { McpService } from "../../src/core/mcp/index.ts";
import { KeyRing, type PersistKey, type StoredKeys } from "../../src/core/secrets.ts";
import { StateStore } from "../../src/core/state.ts";
import type { McpServerConfig, McpServerState } from "../../src/shared/protocol.ts";
import { tempDir, waitFor } from "../workspace/helpers.ts";
import { startHttpServer as start } from "./http-server.mjs";

const SCRIPT = fileURLToPath(new URL("stdio-server.mjs", import.meta.url));
export const TOKEN = "tok-3141592653589793";

export const local = (name: string, mode = "good", more: Partial<{ extra: string; secretNames: string[]; enabled: boolean }> = {}): McpServerConfig => ({
  name, enabled: more.enabled ?? true, secretNames: more.secretNames ?? [], transport: "stdio", command: process.execPath, args: [SCRIPT, mode, more.extra ?? ""],
});
export const remote = (name: string, url: string, secretNames: string[] = []): McpServerConfig =>
  ({ name, enabled: true, secretNames, transport: "http", url });

export async function startHttpServer(mode = "good") {
  const server = await start(mode);
  onTestFinished(() => server.close());
  return server;
}

/** Ends test servers even when an expectation fails. */
export async function service(options: { limits?: Partial<McpLimits>; dataDir?: string; persist?: PersistKey; stored?: StoredKeys; signInFetch?: FetchLike } = {}) {
  const dataDir = options.dataDir ?? path.join(tempDir(), "data");
  const state = await StateStore.open(dataDir);
  const keys = new KeyRing({ persist: options.persist ?? null, stored: options.stored ?? {} });
  const events: McpServerState[][] = [];
  const project: { root: string | null } = { root: tempDir() };
  const mcp = new McpService({
    state, keys, childEnv,
    emit: (event, data) => { if (event === "mcp.changed") events.push(data as McpServerState[]); },
    getRoot: () => project.root,
    ...(options.signInFetch && { signInFetch: options.signInFetch }),
    limits: { connectMs: 5_000, callMs: 5_000, retryMs: 20, retries: 1, stableMs: 60_000, ...options.limits },
  });
  onTestFinished(async () => {
    project.root = null;
    await mcp.sync();
  });
  const of = (name: string) => mcp.list().find((server) => server.config.name === name)!;
  return {
    mcp, state, keys, dataDir, project, events, of,
    settled: (name: string) => waitFor(() => (["ready", "failed"].includes(of(name).state) ? of(name) : null), 10_000),
    call: (server: string, tool: string, input: unknown = {}, signal = new AbortController().signal) => mcp.call(server, tool, input, signal),
  };
}

/** A program that has ended but that its new parent has not looked at yet does not count. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return process.platform !== "linux" || !/\) [ZX] /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}
