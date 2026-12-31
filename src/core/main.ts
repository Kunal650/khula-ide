import path from "node:path";
import { fileURLToPath } from "node:url";
import { APP_NAME, CoreError } from "../shared/protocol.ts";
import type { HeadlessMessage } from "../cli/core.ts";
import { createAgentService } from "./agent/index.ts";
import { ClientHub } from "./clients.ts";
import { Core } from "./core.ts";
import { connectParent } from "./parent.ts";
import { KeyRing } from "./secrets.ts";
import { type RunningServer, startServer } from "./server.ts";
import { defaultDataDir, StateStore } from "./state.ts";
import { errnoOf } from "./workspace/errors.ts";

const USAGE = `Usage: node dist/core/main.js [folder]

Starts ${APP_NAME} on this computer only and prints its address.

  KHULA_PORT         port to use (default: any free one)
  KHULA_DATA_DIR     folder for settings and sessions
  ANTHROPIC_API_KEY, OPENAI_API_KEY   keys for the model providers`;

/** From dist/core when built, from src/core when run from source. */
const uiDir = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../../dist/ui" : "../ui", import.meta.url));

function readPort(value: string | undefined): number {
  if (!value) return 0;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new CoreError("bad-request", "KHULA_PORT must be a number from 0 to 65535.");
  return port;
}

async function main(): Promise<void> {
  const parent = connectParent();
  // Started by "khula run", which gets the address over a private channel and ends the core by closing it.
  const headless = !parent && process.argv[2] === "--headless" && process.send !== undefined;
  if (headless) delete process.env.ELECTRON_RUN_AS_NODE; // Meant for this process, not for the agent's commands.
  const args = parent || headless ? [] : process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) return console.log(USAGE);
  if (args.length > 1 || args[0]?.startsWith("-")) throw new CoreError("bad-request", USAGE);

  const init = await parent?.init;
  const port = init ? init.resume?.port ?? 0 : readPort(process.env.KHULA_PORT);
  const state = await StateStore.open(defaultDataDir());
  const keys = new KeyRing({
    env: process.env,
    stored: init?.keys ?? {},
    persist: parent && init?.canPersist ? parent.saveKey : null,
  });
  await keys.adoptOldKey(state.model);
  // From here on only the key ring has them, whatever a library may look for.
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.OPENAI_API_KEY;

  const hub = new ClientHub();
  const core = new Core({
    state,
    keys,
    hub,
    createAgent: createAgentService,
    onProjectOpened: (root) => parent?.send({ type: "project", root }),
  });

  let server: RunningServer | null = null;
  let stopping = false;
  const stop = async (code: number): Promise<void> => {
    if (stopping) process.exit(code || 1); // Asked twice: do not wait any longer.
    stopping = true;
    setTimeout(() => process.exit(code), 4_000).unref();
    await Promise.allSettled([core.shutdown(), server?.close()]);
    process.exit(code);
  };
  // On Windows, Ctrl+C in a terminal reaches this process too. The program that started it decides.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => { if (!headless || signal !== "SIGINT") void stop(0); });
  if (headless) process.on("disconnect", () => void stop(0));
  if (parent) parent.onShutdown = () => void stop(0);
  const log = (what: string, error: unknown) =>
    console.error(`${what}: ${keys.redact(error instanceof Error ? error.stack ?? error.message : String(error))}`);
  process.on("unhandledRejection", (error) => log("Unexpected error", error));
  process.on("uncaughtException", (error) => {
    log("Fatal error", error);
    void stop(1);
  });

  const folder = init ? init.folder : args[0] && path.resolve(args[0]);
  if (folder) {
    try {
      await core.openProject(folder);
    } catch (error) {
      if (!parent) throw error;
      log("The folder could not be opened", error); // The window can still open another.
    }
  }

  const listen = (at: number) =>
    startServer({ core, hub, uiDir, port: at, redact: (text) => keys.redact(text), ...(init?.resume && { token: init.resume.token }) });
  server = await listen(port).catch((error: unknown) => {
    if (init && errnoOf(error) === "EADDRINUSE") return listen(0);
    throw error;
  });

  if (parent) {
    const { origin, port: used, token, url } = server;
    parent.send({ type: "ready", origin, port: used, token, url });
  } else if (headless) {
    process.send?.({ type: "ready", origin: server.origin, token: server.token } satisfies HeadlessMessage);
  } else {
    console.log(`${APP_NAME} is running. Open this address in your browser:\n\n  ${server.url}\n\nIt contains a password for this session, so do not share it. Press Ctrl+C to stop.`);
  }
}

main().catch((error: unknown) => {
  const inUse = errnoOf(error) === "EADDRINUSE";
  console.error(inUse ? "The port in KHULA_PORT is already in use." : error instanceof Error ? error.message : error);
  process.exit(1);
});
