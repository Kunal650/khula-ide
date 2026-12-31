/** Starts the core for one command, and ends it with that command. */
import { type ChildProcess, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { APP_NAME } from "../shared/protocol.ts";
import type { Address } from "./rpc.ts";

/** Sent once by the process that runs the core. The token travels only over this private channel. */
export type HeadlessMessage = ({ type: "ready" } & Address) | { type: "failed"; message: string };

export interface CoreHandle {
  address: Address;
  stop(): Promise<void>;
}

const START_MS = 60_000;
const STOP_MS = 7_000;

/**
 * The installed app holds the stored keys, which only it can read. So it runs
 * the core, without a window. If it cannot, as on a server without a screen,
 * the core runs alone and has only the keys in the environment.
 */
export async function startCore(onNoApp: () => void): Promise<CoreHandle> {
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env;
  if (process.versions.electron) {
    const noScreen = process.platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY;
    const asRoot = process.platform === "linux" && process.getuid?.() === 0;
    if (!noScreen && !asRoot) {
      try {
        return await start(["--khula-headless"], env, "ignore");
      } catch {
        // Below, without the app.
      }
    }
    onNoApp();
  }
  const entry = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../../dist/core/main.js" : "./main.js", import.meta.url));
  return start([entry, "--headless"], process.versions.electron ? { ...env, ELECTRON_RUN_AS_NODE: "1" } : env, "inherit");
}

function start(args: string[], env: NodeJS.ProcessEnv, stderr: "inherit" | "ignore"): Promise<CoreHandle> {
  const child = spawn(process.execPath, args, {
    env, stdio: ["ignore", "ignore", stderr, "ipc"], windowsHide: true,
    // Ctrl+C is for this program, which then ends the turn in good order.
    detached: process.platform !== "win32",
  });
  return new Promise((resolve, reject) => {
    const fail = (message: string): void => {
      clearTimeout(late);
      if (child.connected) child.disconnect();
      child.kill();
      reject(new Error(message));
    };
    const late = setTimeout(() => fail(`${APP_NAME}'s core did not start in time.`), START_MS);
    child.on("error", (error) => fail(`${APP_NAME}'s core could not be started: ${error.message}`));
    child.on("exit", () => fail(`${APP_NAME}'s core ended while it was starting.`));
    child.on("message", (message: HeadlessMessage) => {
      if (message.type === "failed") return fail(message.message);
      clearTimeout(late);
      child.removeAllListeners("exit");
      resolve({ address: { origin: message.origin, token: message.token }, stop: () => stop(child) });
    });
  });
}

/** It ends when the channel closes, which also happens if this program is killed. */
async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  if (child.connected) child.disconnect();
  const late = setTimeout(() => child.kill("SIGKILL"), STOP_MS);
  await ended;
  clearTimeout(late);
}
