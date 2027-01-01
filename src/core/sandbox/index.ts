/**
 * Runs the agent's commands with less power than the person has. Windows, macOS
 * and Linux each bring their own means for that. They do not do the same, and
 * the person is told what theirs does (SandboxStatus).
 *
 * It limits what a command does while it runs. A file that the command leaves in
 * the project can still do harm when someone runs or opens it outside later.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CoreError, type SandboxStatus } from "../../shared/protocol.ts";
import { isInside } from "../workspace/index.ts";
import { KEPT } from "./hidden.ts";
import { bubblewrapArgs } from "./linux.ts";
import { seatbeltProfile } from "./macos.ts";

export interface Box {
  /** The project. The command may change what is in it. */
  root: string;
  /** Khula's own data, which it may not see. */
  dataDir: string;
  /** For temporary files, kept between commands. */
  tmp: string;
  cache: string;
  network: boolean;
}

/** A program with its arguments, to start instead of a shell. */
export interface Launch {
  program: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

const SEATBELT = "/usr/bin/sandbox-exec";
const WINDOWS_HELPER = ["./khula-sandbox.exe", "../../../dist/core/khula-sandbox.exe"]
  .map((name) => fileURLToPath(new URL(name, import.meta.url)));
const windowsHelper = (): string | undefined => WINDOWS_HELPER.find((file) => existsSync(file));

const run = (program: string, args: string[], timeout: number): Promise<{ ok: boolean; text: string }> =>
  new Promise((resolve) => {
    execFile(program, args, { timeout, windowsHide: true, encoding: "utf8" }, (error, _, stderr) =>
      resolve({ ok: !error, text: (stderr.trim() || error?.message || "").split("\n")[0]!.slice(0, 300) }));
  });

/** What this system can do. Looked at anew each time: a missing program may have been installed. */
export async function sandboxStatus(platform: NodeJS.Platform = process.platform): Promise<SandboxStatus> {
  if (platform === "win32") {
    return { hidesSecrets: false, closesNetwork: false, problem: windowsHelper() ? null : "Khula's helper program khula-sandbox.exe is missing. A virus scanner may have removed it." };
  }
  const can = { hidesSecrets: true, closesNetwork: true };
  if (platform === "darwin") {
    const { ok, text } = await run(SEATBELT, ["-p", "(version 1)(allow default)", "/usr/bin/true"], 5_000);
    return { ...can, problem: ok ? null : `sandbox-exec does not work here: ${text}` };
  }
  if (platform === "linux") {
    const { ok, text } = await run("bwrap", ["--unshare-all", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "true"], 5_000);
    return { ...can, problem: ok ? null : /ENOENT/.test(text) ? "It needs the program bubblewrap. Install it with your package manager, for example: sudo apt install bubblewrap" : `bubblewrap does not work here: ${text}` };
  }
  return { hidesSecrets: false, closesNetwork: false, problem: "There is no sandbox for this system." };
}

async function boxFor(root: string, dataDir: string, network: boolean): Promise<Box> {
  if (isInside(root, dataDir)) throw new CoreError("bad-request", "This folder also holds Khula's own data, so there can be no sandbox for it. Open a folder with a single project.");
  const own = path.join(dataDir, "sandbox", createHash("sha256").update(root).digest("hex").slice(0, 16));
  const [tmp, cache] = [path.join(own, "tmp"), path.join(own, "cache")];
  for (const dir of [tmp, cache]) await mkdir(dir, { recursive: true, mode: 0o700 });
  return { root, dataDir: await realpath(dataDir), tmp: await realpath(tmp), cache: await realpath(cache), network };
}

/** An identity that only the sandbox of this project uses. It belongs to no account. */
export function projectSid(root: string): string {
  const hash = createHash("sha256").update(`khula ${root.toLowerCase()}`).digest();
  return `S-1-5-21-${[0, 4, 8].map((at) => hash.readUInt32LE(at)).join("-")}-${1000 + hash.readUInt16LE(12)}`;
}

function windowsAccess({ root, tmp, cache }: Box): string[] {
  return ["--sid", projectSid(root), ...[root, tmp, cache].flatMap((dir) => ["--write", dir]), ...KEPT.flatMap((name) => ["--keep", path.join(root, name)])];
}

/** Gives or takes the access that Windows notes on the project's files. Elsewhere there is nothing to do. */
export async function setWindowsAccess(root: string, dataDir: string, on: boolean): Promise<void> {
  if (process.platform !== "win32") return;
  const helper = windowsHelper();
  if (!helper) { if (on) throw new CoreError("failed", (await sandboxStatus()).problem!); return; }
  const { ok, text } = await run(helper, [on ? "grant" : "forget", ...windowsAccess(await boxFor(root, dataDir, false))], 10 * 60_000);
  if (!ok) throw new CoreError("failed", `Windows did not ${on ? "set" : "take back"} the access for the sandbox: ${text}`);
}

/** How to start this shell command in the sandbox. Throws if there is none: it never falls back to a start without. */
export async function inSandbox(command: string, env: NodeJS.ProcessEnv, where: { root: string; dataDir: string; network: boolean }): Promise<Launch> {
  const { problem } = await sandboxStatus();
  if (problem) throw new CoreError("failed", `The sandbox is not available, so the command did not run. ${problem}`);
  const box = await boxFor(where.root, where.dataDir, where.network);
  const tmp = process.platform === "linux" ? "/tmp" : box.tmp;
  const inside: NodeJS.ProcessEnv = { ...env };
  // They lead to services outside.
  for (const name of ["DBUS_SESSION_BUS_ADDRESS", "SSH_AUTH_SOCK", "WSL_INTEROP", "XDG_RUNTIME_DIR"]) delete inside[name];
  for (const name of Object.keys(inside)) if (/^(tmpdir|tmp|temp)$/i.test(name)) delete inside[name];
  Object.assign(inside, {
    TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    XDG_CACHE_HOME: box.cache, npm_config_cache: path.join(box.cache, "npm"), PIP_CACHE_DIR: path.join(box.cache, "pip"), GOCACHE: path.join(box.cache, "go"),
    GIT_OPTIONAL_LOCKS: "0", // .git cannot be written to.
    KHULA_SANDBOX: "1",
  });
  switch (process.platform) {
    case "win32": return { program: windowsHelper()!, args: ["run", ...windowsAccess(box), "--cwd", box.root, "--command", command], env: inside };
    case "darwin": return { program: SEATBELT, args: ["-p", seatbeltProfile(box), "/bin/sh", "-c", command], env: inside };
    default: return { program: "bwrap", args: bubblewrapArgs(box, command), env: inside };
  }
}
