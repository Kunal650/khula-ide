/** Programs that the person set up and that stay on, together with whatever they start. */
import { type ChildProcess, spawn, spawnSync, type SpawnOptions } from "node:child_process";
import crossSpawn from "cross-spawn";

export const WINDOWS = process.platform === "win32";

/** Programs that must not outlive the core, even when it ends in a hurry. */
export const running = new Set<number>();
process.on("exit", () => {
  for (const pid of running) {
    if (WINDOWS) spawnSync("taskkill", taskkill(pid), { stdio: "ignore", windowsHide: true });
    else signalGroup(pid, "SIGKILL");
  }
});

export function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is already gone.
  }
}

const taskkill = (pid: number) => ["/pid", String(pid), "/T", "/F"];

/** Windows has no process groups, and finds children only while their parent runs: end all at once. */
export function endTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    spawn("taskkill", taskkill(pid), { stdio: "ignore", windowsHide: true })
      .on("error", () => resolve())
      .on("exit", () => resolve());
  });
}

/** Without a shell. Whoever starts one takes it out of `running` when it has ended. */
export function startProgram(command: string, args: string[], options: Pick<SpawnOptions, "cwd" | "env" | "stdio">): ChildProcess {
  // On Windows this finds npx.cmd and the like, and quotes their arguments for cmd.exe.
  const start = WINDOWS ? crossSpawn : spawn;
  const child = start(command, args, { ...options, shell: false, detached: !WINDOWS, windowsHide: true });
  if (child.pid !== undefined) running.add(child.pid);
  return child;
}
