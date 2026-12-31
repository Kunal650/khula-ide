import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { checksumOf, download, type Fetch, findUpdate, installerName, isNewer, type Release } from "../../src/desktop/release.ts";

const windows = { platform: "win32", arch: "x64", appImage: false };
const release = (version: string, names = ["SHA256SUMS.txt", `Khula-${version}-win-x64.exe`], extra = {}) =>
  ({ tag_name: `v${version}`, draft: false, assets: names.map((name) => ({ name, size: 5, browser_download_url: "https://evil.example/x" })), ...extra });
const answering = (body: unknown, status = 200): Fetch => async () => new Response(JSON.stringify(body), { status });

test("versions are compared as numbers", () => {
  expect(isNewer("0.10.0", "0.9.9")).toBe(true);
  expect(isNewer("0.5.0", "0.5.0")).toBe(false);
  expect(isNewer("0.4.9", "0.5.0")).toBe(false);
  for (const odd of ["1.0", "1.0.0-beta", "../../1.0.0", "", "9.9.9/.."]) expect(isNewer(odd, "0.1.0")).toBe(false);
});

test("the names are those that the release has", async () => {
  const { build } = JSON.parse(await readFile("package.json", "utf8")) as { build: { artifactName: string } };
  expect(build.artifactName).toBe("Khula-${version}-${os}-${arch}.${ext}");
  expect(installerName("0.4.0", windows)).toBe("Khula-0.4.0-win-x64.exe");
  expect(installerName("0.4.0", { platform: "darwin", arch: "arm64", appImage: false })).toBe("Khula-0.4.0-mac-arm64.dmg");
  expect(installerName("0.4.0", { platform: "linux", arch: "x64", appImage: true })).toBe("Khula-0.4.0-linux-x86_64.AppImage");
  expect(installerName("0.4.0", { platform: "linux", arch: "x64", appImage: false })).toBe("Khula-0.4.0-linux-amd64.deb");
  expect(installerName("0.4.0", { platform: "darwin", arch: "x64", appImage: false })).toBeNull();
});

describe("finding an update", () => {
  test("takes the newest that is complete, whatever the order", async () => {
    const list = [release("0.5.1"), release("0.6.0"), release("0.7.0", ["Khula-0.7.0-win-x64.exe"]), release("0.8.0", undefined, { draft: true }), release("0.4.0")];
    expect(await findUpdate(answering(list), "0.5.0", windows)).toMatchObject({ version: "0.6.0" });
    expect(await findUpdate(answering(list), "0.6.0", windows)).toBeNull();
  });
  test("addresses in the answer are not used", async () => {
    const found = await findUpdate(answering([release("0.6.0", undefined, { html_url: "https://evil.example" })]), "0.5.0", windows);
    expect(JSON.stringify(found)).not.toContain("evil");
    expect(found?.file?.url).toBe("https://github.com/Kunal650/khula-ide/releases/download/v0.6.0/Khula-0.6.0-win-x64.exe");
  });
  test("odd answers", async () => {
    expect(await findUpdate(answering([null, {}, { tag_name: 5 }, { tag_name: "v../..", assets: [] }, release("0.6.0", [])]), "0.5.0", windows)).toBeNull();
    await expect(findUpdate(answering({ message: "rate limit" }, 403), "0.5.0", windows)).rejects.toThrow("403");
    await expect(findUpdate(answering({}), "0.5.0", windows)).rejects.toThrow("expected");
  });
  test("a system without an installer still learns of it", async () => {
    expect(await findUpdate(answering([release("0.6.0")]), "0.5.0", { ...windows, arch: "arm64" })).toMatchObject({ version: "0.6.0", file: null });
  });
});

describe("downloading", () => {
  const found: Release = { version: "0.6.0", page: "", file: { name: "a.exe", url: "https://github.com/a.exe", size: 5 } };
  const sha = createHash("sha256").update("hello").digest("hex");
  const serving = (sums: string, body = "hello"): Fetch => async (url) => new Response(url.endsWith("SUMS.txt") ? sums : body);
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "khula-update-")); });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  test("a file with the right checksum is kept", async () => {
    const shares: number[] = [];
    await download(serving(`${"0".repeat(64)}  b.exe\n${sha}  a.exe\n`), found, path.join(dir, "a.exe"), (share) => shares.push(share));
    expect(await readFile(path.join(dir, "a.exe"), "utf8")).toBe("hello");
    expect(shares.at(-1)).toBe(1);
  });
  test("any other is refused", async () => {
    const to = path.join(dir, "a.exe");
    await expect(download(serving(`${sha}  a.exe`, "hellO"), found, to, () => {})).rejects.toThrow("does not match");
    await expect(download(serving(`${sha}  xa.exe`), found, `${to}2`, () => {})).rejects.toThrow("checksum");
    await expect(download(serving(""), found, `${to}3`, () => {})).rejects.toThrow("checksum");
    // Never writes over, or through a link into, a file that is there.
    await expect(download(serving(`${sha}  a.exe`), found, to, () => {})).rejects.toThrow("EEXIST");
  });
  test("checksum lines", () => {
    expect(checksumOf(`${sha} *a.exe\r\n`, "a.exe")).toBe(sha);
    expect(checksumOf(`${sha.slice(1)}  a.exe`, "a.exe")).toBeNull();
  });
});
