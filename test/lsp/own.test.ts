/** Language servers that the person adds in Settings. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { languageServersSchema } from "../../src/core/schemas.ts";
import type { LanguageServerConfig } from "../../src/shared/protocol.ts";
import { FakeClient, SLOW, startCore, startService, tempDir, TestClient, waitFor } from "./helpers.ts";

const FAKE = fileURLToPath(new URL("./fake-server.mjs", import.meta.url));
const HERE = { line: 1, column: 1 };
const server = (name: string, extensions: string[], more: string[] = ["ok"], command = process.execPath): LanguageServerConfig =>
  ({ name, extensions, command, args: command === process.execPath ? [FAKE, ...more] : more });
const lines = (file: string): string[] => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
const isAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("what counts as a language server", () => {
  const ok = (...servers: unknown[]): boolean => languageServersSchema.safeParse(servers).success;
  const go = { name: "Go", extensions: [".go"], command: "gopls", args: [] };
  expect(ok(go, { ...go, name: "C++", extensions: [".cpp", ".h"], command: "/usr/bin/clangd" })).toBe(true);
  expect(ok({ ...go, command: "C:\\go\\gopls.exe" })).toBe(true);
  // A program of the project itself, or one that takes the place of what Khula brings.
  for (const command of ["./gopls", "bin/gopls", "..\\gopls.exe", "", "a\0b"]) expect(ok({ ...go, command }), command).toBe(false);
  for (const name of ["Python", "typescript", "__proto__", "constructor", "", "a\nb", "\u202eoG", "<b>"]) expect(ok({ ...go, name }), name).toBe(false);
  for (const extension of [".ts", ".PY", "go", ".", ".a/b", ".*", "."]) expect(ok({ ...go, extensions: [extension] }), extension).toBe(false);
  expect(ok({ ...go, extensions: [] })).toBe(false);
  expect(ok(go, { ...go, extensions: [".mod"] })).toBe(false);
  expect(ok(go, { ...go, name: "Other" })).toBe(false);
});

test("it gets the files with its endings, and only those", async () => {
  const log = path.join(tempDir(), "log");
  const { service, stateOf } = startService(tempDir(), { own: [server("Rust", [".rs"], ["odd", log])] });
  const client = new FakeClient();
  service.open(client, "a.go", "x");
  service.open(client, "a.rs", "fn");
  expect(stateOf("typescript")).toBe("off");
  await waitFor(() => stateOf("Rust") === "ready");
  expect((await service.hover(client, "a.rs", HERE))?.markdown).toContain("https://example.com");
  expect(await service.hover(client, "a.go", HERE)).toBeNull();
  expect(await service.format(client, "a.rs", "fn", { tabSize: 2, insertSpaces: true })).toBeNull(); // It never said that it can.
  const opened = lines(log).map((line) => JSON.parse(line)).filter(({ method }) => method === "textDocument/didOpen");
  expect(opened.map(({ params }) => [path.basename(params.textDocument.uri), params.textDocument.languageId])).toEqual([["a.rs", "rust"]]);
});

test("a program that is not there is not tried again and again", async () => {
  const { service, messages, states, stateOf } = startService(tempDir(), { own: [server("Go", [".go"], [], "no-such-gopls")] });
  service.open(new FakeClient(), "a.go", "x");
  await waitFor(() => stateOf("Go") === "failed");
  expect(states).toEqual(["Go starting", "Go failed"]);
  expect(messages.at(-1)).toMatch(process.platform === "win32" ? /./ : /"no-such-gopls" was not found/);
  await expect(service.definition("a.go", HERE)).rejects.toMatchObject({ code: "failed", message: /^Go support is off/ });
});

test("a change in Settings ends the old program with all it started, and leaves the others", async () => {
  const dir = tempDir();
  // As a script of a package manager does: the server proper is a child of what was started.
  writeFileSync(path.join(dir, "wrap.mjs"), `
    import { spawn } from "node:child_process"; import { appendFileSync } from "node:fs";
    const child = spawn(process.execPath, process.argv.slice(3), { stdio: "inherit" });
    appendFileSync(process.argv[2], process.pid + "\\n" + child.pid + "\\n");`);
  const wrapped = (name: string, extension: string): LanguageServerConfig =>
    ({ name, extensions: [extension], command: process.execPath, args: [path.join(dir, "wrap.mjs"), path.join(dir, name), FAKE, "ok"] });
  const pids = (name: string): number[] => lines(path.join(dir, name)).map(Number);
  const [go, rust] = [wrapped("Go", ".go"), wrapped("Rust", ".rs")];
  const { service, stateOf } = startService(tempDir(), { own: [go, rust] });
  const client = new FakeClient();
  service.open(client, "a.go", "x");
  service.open(client, "a.rs", "x");
  await waitFor(() => stateOf("Go") === "ready" && stateOf("Rust") === "ready", SLOW);
  const [old, kept] = [pids("Go"), pids("Rust")];
  service.configure([{ ...go, extensions: [".go", ".mod"] }, { ...rust }]);
  await waitFor(() => !old.some(isAlive), SLOW);
  expect(kept.every(isAlive)).toBe(true);
  expect([stateOf("Go"), stateOf("Rust")]).toEqual(["off", "ready"]);
  service.open(client, "a.go", "x");
  await waitFor(() => stateOf("Go") === "ready", SLOW);
  service.configure([]);
  await waitFor(() => ![...pids("Go"), ...kept].some(isAlive), SLOW);
  expect(service.status().map((status) => status.server)).toEqual(["typescript", "python"]);
  service.open(client, "a.go", "x"); // Nobody's now, and no error.
});

test("it is saved for all projects, and nothing runs without trust", async () => {
  const log = path.join(tempDir(), "log");
  const core = await startCore();
  const client = await TestClient.connect(core.server);
  const list = [server("Go", [".go"], ["ok", log])];
  expect(await client.call("settings.setLanguageServers", list)).toMatchObject({ languageServers: list });
  await client.call("project.open", { root: tempDir({ "a.go": "x" }) });
  await expect(client.call("lsp.open", { path: "a.go", content: "x" })).rejects.toMatchObject({ code: "untrusted" });
  await client.call("project.trust", { trusted: true });
  await client.call("lsp.open", { path: "a.go", content: "x" });
  await waitFor(async () => (await client.call("lsp.status", {})).find((status) => status.server === "Go")?.state === "ready", SLOW);
  await client.call("project.trust", { trusted: false });
  expect((await client.call("lsp.status", {})).find((status) => status.server === "Go")?.state).toBe("off");
  await expect(client.call("settings.setLanguageServers", [{ ...list[0]!, command: "./go" }])).rejects.toMatchObject({ code: "bad-request" });
  expect((await client.call("settings.get", {})).languageServers).toEqual(list);
});
