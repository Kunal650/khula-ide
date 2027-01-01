import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { isInside } from "../workspace/index.ts";
import type { Box } from "./index.ts";
import { hiddenPaths, KEPT } from "./hidden.ts";

/** Sockets of desktop and system services are in /run. Through them a command could have work done outside. */
const FROM_RUN = ["/run/systemd/resolve", "/run/current-system", "/run/resolvconf", "/run/NetworkManager/resolv.conf"];

/** Arguments for bubblewrap. Later ones cover earlier ones. */
export function bubblewrapArgs({ root, dataDir, tmp, cache, network }: Box, command: string, home?: string): string[] {
  const args = [
    "--unshare-all", ...(network ? ["--share-net"] : []), "--die-with-parent", "--new-session", "--cap-drop", "ALL",
    "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/run", "--bind", tmp, "/tmp",
  ];
  for (const from of FROM_RUN) args.push("--ro-bind-try", from, from);
  const hidden = [...new Set([...hiddenPaths(home), dataDir].filter((entry) => existsSync(entry)).map((entry) => realpathSync(entry)))]
    .flatMap((entry) => (statSync(entry).isDirectory() ? [["--tmpfs", entry]] : [["--ro-bind", "/dev/null", entry]]));
  const around = ([, ...rest]: string[]): boolean => [root, cache].some((kept) => isInside(rest.at(-1)!, kept));
  for (const hide of hidden.filter(around)) args.push(...hide);
  args.push("--bind", root, root, "--bind", cache, cache);
  for (const hide of hidden.filter((entry) => !around(entry))) args.push(...hide);
  for (const name of KEPT) {
    const entry = path.join(root, name);
    // Mounted on itself, it also cannot be moved away.
    if (existsSync(entry)) args.push("--ro-bind", entry, entry);
  }
  for (const empty of ["/run", ...hidden.filter(([how]) => how === "--tmpfs").map((entry) => entry[1]!)]) args.push("--remount-ro", empty);
  return [...args, "--chdir", root, "--", "/bin/sh", "-c", command];
}
