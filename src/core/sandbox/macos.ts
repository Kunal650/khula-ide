import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import type { Box } from "./index.ts";
import { hiddenPaths, KEPT } from "./hidden.ts";

const text = (value: string): string => JSON.stringify(value);

/** System services that ordinary programs need. None of them starts programs or opens files for others. */
const SERVICES = [
  "com.apple.system.logger", "com.apple.logd", "com.apple.system.notification_center", "com.apple.bsd.dirhelper",
  "com.apple.system.opendirectoryd.libinfo", "com.apple.system.opendirectoryd.membership",
  "com.apple.FontObjectsServer", "com.apple.fonts", "com.apple.PowerManagement.control",
];
const NETWORK_SERVICES = [
  "com.apple.trustd", "com.apple.trustd.agent", "com.apple.SystemConfiguration.configd", "com.apple.SystemConfiguration.DNSConfiguration",
  "com.apple.networkd", "com.apple.ocspd", "com.apple.SecurityServer",
];

/** A profile for sandbox-exec. What it does not allow is refused, and of two rules for the same thing the last one counts. */
export function seatbeltProfile({ root, dataDir, tmp, cache, network }: Box, home?: string): string {
  const own = [root, tmp, cache];
  const real = (entry: string): string => (existsSync(entry) ? realpathSync(entry) : entry);
  const subpaths = (entries: string[]): string => entries.map((entry) => `(subpath ${text(entry)})`).join(" ");
  const services = (names: string[]): string => `(allow mach-lookup ${names.map((name) => `(global-name ${text(name)})`).join(" ")})`;
  /** In case the project itself holds such a folder. */
  const within = hiddenPaths(home).map(real).filter((entry) => entry.startsWith(`${root}/`));
  const kept = KEPT.map((name) => path.join(root, name));
  return [
    "(version 1)", "(deny default)",
    "(allow process-exec process-fork)",
    "(allow signal process-info* mach-priv-task-port (target same-sandbox))",
    "(allow sysctl-read user-preference-read ipc-posix-shm ipc-posix-sem pseudo-tty)",
    services(SERVICES),
    "(allow file-read* file-test-existence file-map-executable)",
    `(deny file-read* file-map-executable ${subpaths([...hiddenPaths(home), dataDir].map(real))})`,
    `(allow file-read* file-map-executable ${subpaths(own)})`,
    ...(within.length > 0 ? [`(deny file-read* file-map-executable ${subpaths(within)})`] : []),
    `(allow file-write* ${subpaths(own)})`,
    "(allow file-write-data file-ioctl (literal \"/dev/null\") (literal \"/dev/zero\") (literal \"/dev/tty\") (literal \"/dev/dtracehelper\") (literal \"/dev/ptmx\") (regex #\"^/dev/ttys[0-9]+\") (subpath \"/dev/fd\"))",
    `(deny file-write* ${subpaths(kept)})`,
    // Servers and their tests talk to each other on this computer.
    "(allow system-socket)",
    "(allow network-bind network-inbound (local ip \"localhost:*\"))",
    "(allow network-outbound (remote ip \"localhost:*\"))",
    `(allow network-bind network-inbound (local unix-socket ${subpaths(own)}))`,
    `(allow network-outbound (remote unix-socket ${subpaths(own)}))`,
    ...(network ? [
      "(allow network-bind network-inbound (local ip))", "(allow network-outbound (remote ip))",
      "(allow network-outbound (literal \"/private/var/run/mDNSResponder\"))",
      services(NETWORK_SERVICES),
    ] : []),
  ].join("\n");
}
