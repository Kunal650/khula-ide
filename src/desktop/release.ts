/** Finds a newer release on GitHub and downloads it. No Electron here, so that it can be tested. */
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";

const REPOSITORY = "Kunal650/khula-ide";
const LIST = `https://api.github.com/repos/${REPOSITORY}/releases?per_page=20`;
const VERSION = /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/;
const MAX_BYTES = 1024 ** 3;

export type Fetch = (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;
export interface Release {
  version: string;
  page: string;
  /** Null when there is no installer for this system: only the page can help. */
  file: { name: string; url: string; size: number } | null;
}

export function isNewer(version: string, than: string): boolean {
  const [a, b] = [VERSION.exec(version), VERSION.exec(than)];
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) if (a[i] !== b[i]) return Number(a[i]) > Number(b[i]);
  return false;
}

/** As electron-builder names them, see package.json. */
export function installerName(version: string, system: { platform: string; arch: string; appImage: boolean }): string | null {
  const suffix = ({
    "win32 x64": "win-x64.exe",
    "darwin arm64": "mac-arm64.dmg",
    "linux x64": system.appImage ? "linux-x86_64.AppImage" : "linux-amd64.deb",
  } as Record<string, string | undefined>)[`${system.platform} ${system.arch}`];
  return suffix ? `Khula-${version}-${suffix}` : null;
}

/** The newest release after `current`, or null. The answer is data from outside: only versions and sizes are taken from it. */
export async function findUpdate(fetch: Fetch, current: string, system: Parameters<typeof installerName>[1]): Promise<Release | null> {
  const response = await fetch(LIST, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`GitHub did not answer as expected (${response.status}). Try again later.`);
  const list: unknown = await response.json();
  if (!Array.isArray(list)) throw new Error("GitHub did not answer as expected. Try again later.");
  let newest: Release | null = null;
  for (const entry of list as { tag_name?: unknown; draft?: unknown; assets?: unknown }[]) {
    if (typeof entry?.tag_name !== "string" || entry.draft === true || !Array.isArray(entry.assets)) continue;
    const version = entry.tag_name.replace(/^v/, "");
    if (!isNewer(version, newest?.version ?? current)) continue;
    const assets = entry.assets as { name?: unknown; size?: unknown }[];
    const has = (name: string) => assets.find((asset) => asset?.name === name);
    // Right after publishing, the files are still being built.
    if (!has("SHA256SUMS.txt")) continue;
    const name = installerName(version, system);
    const size = name ? has(name)?.size : undefined;
    newest = {
      version,
      page: `https://github.com/${REPOSITORY}/releases/tag/v${version}`,
      file: name && typeof size === "number" ? { name, size, url: `https://github.com/${REPOSITORY}/releases/download/v${version}/${name}` } : null,
    };
  }
  return newest;
}

/** The checksum of one file in the format of sha256sum. */
export function checksumOf(sums: string, name: string): string | null {
  for (const line of sums.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (match?.[2] === name) return match[1]!;
  }
  return null;
}

/** Writes the installer to `target`, a new file. Throws, and the file must not be used, unless its checksum is right. */
export async function download(fetch: Fetch, release: Release, target: string, onProgress: (share: number) => void): Promise<void> {
  const { file, version } = release;
  if (!file) throw new Error("There is no installer for this system.");
  const sums = await fetch(`https://github.com/${REPOSITORY}/releases/download/v${version}/SHA256SUMS.txt`, { signal: AbortSignal.timeout(30_000) });
  const expected = sums.ok ? checksumOf(await sums.text(), file.name) : null;
  if (!expected) throw new Error("The checksum of the new version could not be read, so it was not downloaded.");
  const response = await fetch(file.url);
  if (!response.ok || !response.body) throw new Error(`The download failed (${response.status}). Try again later.`);
  const hash = createHash("sha256");
  let received = 0;
  const out = await open(target, "wx", 0o700);
  try {
    for await (const chunk of response.body) {
      received += chunk.byteLength;
      if (received > MAX_BYTES) throw new Error("The download is larger than it should be.");
      hash.update(chunk);
      await out.writeFile(chunk);
      onProgress(Math.min(1, received / file.size));
    }
  } finally {
    await out.close();
  }
  if (hash.digest("hex") !== expected) throw new Error("The download does not match its published checksum, so it was not installed.");
}
