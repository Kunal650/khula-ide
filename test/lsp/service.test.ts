import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import type { LanguageServiceOptions } from "../../src/core/lsp/index.ts";
import { unpacked } from "../../src/core/lsp/programs.ts";
import { Uris } from "../../src/core/lsp/uris.ts";
import { FakeClient, SLOW, startCore, startService, tempDir, TestClient, waitFor } from "./helpers.ts";

const FAKE = fileURLToPath(new URL("./fake-server.mjs", import.meta.url));

function fake(mode: string, options: Partial<LanguageServiceOptions> = {}) {
  const log = path.join(tempDir(), "log");
  const started = startService(tempDir(), {
    ...options,
    limits: { restartMs: 5, startMs: 5_000, ...options.limits },
    find: async () => ({ command: process.execPath, args: [FAKE, mode, log] }),
  });
  const received = (): { method?: string; params?: any; id?: string; result?: any; error?: any }[] =>
    existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  return { ...started, received, of: (method: string) => received().filter((message) => message.method === method) };
}
const HERE = { line: 1, column: 1 };

test("a server that never answers fails in time, and is replaced", async () => {
  const { service, states } = fake("hang", { timeouts: { hover: 150 }, limits: { silentRequests: 2 } });
  const client = new FakeClient();
  service.open(client, "a.ts", "x");
  await waitFor(() => states.includes("typescript ready"));
  await expect(service.hover(client, "a.ts", HERE)).rejects.toMatchObject({ code: "failed", message: /in time/ });
  await expect(service.hover(client, "a.ts", HERE)).rejects.toMatchObject({ code: "failed" });
  await waitFor(() => states.filter((state) => state === "typescript ready").length === 2);
});

test("a server that never starts is given up", async () => {
  const { service, stateOf } = fake("no-start", { limits: { startMs: 60, crashes: 2 }, timeouts: { hover: 30 } });
  const client = new FakeClient();
  service.open(client, "a.py", "x");
  await expect(service.hover(client, "a.py", HERE)).rejects.toMatchObject({ code: "failed" });
  await waitFor(() => stateOf("python") === "failed");
  // From now on answers come at once.
  await expect(service.hover(client, "a.py", HERE)).rejects.toMatchObject({ code: "failed", message: /did not start/ });
});

test("a server that no longer reads is replaced before its backlog grows", async () => {
  const { service, messages, states } = fake("deaf", { limits: { backlog: 5_000_000 } });
  const client = new FakeClient();
  service.open(client, "a.ts", "x");
  await waitFor(() => states.includes("typescript ready"));
  for (let i = 0; i < 10; i++) service.change(client, "a.ts", `${i}${"y".repeat(1_000_000)}`);
  await waitFor(() => messages.some((message) => message.includes("stopped reading")));
});

test.each([["garbage", "not a message"], ["bad-json", "makes no sense"], ["huge", "too large"], ["crash", "code 3"]])(
  "%s: restarts a few times, then stays off", async (mode, reason) => {
    const { service, messages, stateOf, states } = fake(mode, { limits: { crashes: 3 } });
    const client = new FakeClient();
    service.open(client, "a.ts", "x");
    await waitFor(() => stateOf("typescript") === "failed", SLOW);
    expect(messages.at(-1)).toContain(reason);
    expect(messages.at(-1)).toContain("stays off");
    expect(states.filter((state) => state === "typescript ready")).toHaveLength(3);
    await expect(service.definition("a.ts", HERE)).rejects.toMatchObject({ code: "failed" });
  });

test("a missing program is a clear failure", async () => {
  const { service, messages, stateOf } = startService(tempDir(), { find: async () => { throw new Error("gone"); } });
  service.open(new FakeClient(), "a.ts", "x");
  await waitFor(() => stateOf("typescript") === "failed");
  expect(messages).toEqual(["It is not installed for this system."]);
});

test("odd answers are cleaned or left out", async () => {
  const { service, diagnostics } = fake("odd");
  const client = new FakeClient();
  service.open(client, "a.ts", "");
  const completion = await service.completion(client, "a.ts", HERE);
  expect(completion.items).toHaveLength(500);
  expect(completion.incomplete).toBe(true);
  const labels = completion.items.map((item) => item.label);
  expect(labels).toContain("fine");
  expect(labels).not.toContain("far");
  expect(labels, "half of its edits are unusable").not.toContain("half");

  const hover = await service.hover(client, "a.ts", HERE);
  expect(hover?.markdown.startsWith("````ts\na ``` b\n````\n\nhere [there](https://example.com)")).toBe(true);
  expect(hover?.markdown.length).toBeLessThan(21_000);
  expect(hover).not.toHaveProperty("range");
  expect(await service.definition("a.ts", HERE)).toEqual([]);
  expect(await service.signature(client, "a.ts", HERE)).toBeNull();
  await expect(service.references("a.ts", HERE)).rejects.toMatchObject({ message: "TypeScript support could not answer." });

  const items = await waitFor(() => diagnostics.get("a.ts"));
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ severity: "error" });
  expect(items[0]!.message.length).toBeLessThan(3_000);
  expect([...diagnostics.keys()]).toEqual(["a.ts"]);
});

test("the server's own requests are answered, and edits refused", async () => {
  const { service, received } = fake("asks");
  service.open(new FakeClient(), "a.ts", "");
  const answer = (id: string) => received().find((message) => message.id === id);
  await waitFor(() => answer("edit") && answer("config") && answer("odd"));
  expect(answer("edit")!.result.applied).toBe(false);
  expect(answer("config")!.result).toEqual([null, { tsserver: { automaticTypeAcquisition: { enabled: false } } }]);
  expect(answer("odd")!.error.code).toBe(-32601);
});

test("two clients share a document: the last change wins, and it closes with the last of them", async () => {
  const { service, of, states } = fake("plain");
  const [one, two] = [new FakeClient(), new FakeClient()];
  service.open(one, "a.ts", "same");
  await waitFor(() => states.includes("typescript ready"));
  service.open(two, "a.ts", "same");
  service.change(one, "a.ts", "from one");
  service.change(two, "a.ts", "from two");
  service.clientLeft(two);
  expect(() => service.change(two, "a.ts", "late")).toThrow("not open");
  service.close(one, "a.ts");
  await expect(service.hover(one, "a.ts", HERE)).rejects.toMatchObject({ code: "bad-request" });
  await waitFor(() => of("textDocument/didClose").length === 1);
  expect(of("textDocument/didOpen")).toHaveLength(1);
  const changes = of("textDocument/didChange").map(({ params }) => [params.textDocument.version, params.contentChanges[0].text]);
  // The text of the client that stays is the one that counts.
  expect(changes).toEqual([[2, "from one"], [3, "from two"], [4, "from one"]]);
});

test("a newer question replaces the one before", async () => {
  const { service, of, states } = fake("hang", { timeouts: { completion: 400 } });
  const [one, two] = [new FakeClient(), new FakeClient()];
  service.open(one, "a.ts", "");
  await waitFor(() => states.includes("typescript ready"));
  const first = service.completion(one, "a.ts", HERE);
  const other = service.completion(two, "a.ts", HERE);
  const second = service.completion(one, "a.ts", HERE);
  expect(await first).toEqual({ items: [], incomplete: true });
  await expect(other).rejects.toMatchObject({ code: "failed" });
  await expect(second).rejects.toMatchObject({ code: "failed" });
  // The first one was given up before it was even sent.
  await waitFor(() => of("$/cancelRequest").length === 2);
  expect(of("textDocument/completion")).toHaveLength(2);
});

test("very large files are not sent, other files need no server, and paths stay inside", async () => {
  const { service, of, states } = fake("plain");
  const client = new FakeClient();
  service.open(client, "notes.md", "x");
  expect(await service.completion(client, "notes.md", HERE)).toEqual({ items: [], incomplete: false });
  expect(await service.hover(client, "notes.md", HERE)).toBeNull();
  expect(await service.definition("notes.md", HERE)).toEqual([]);
  expect(states).toEqual([]);
  expect(() => service.open(client, "../out.ts", "")).toThrow("outside");
  service.open(client, "big.ts", "z".repeat(2_000_001));
  service.open(client, "a.ts", "");
  await waitFor(() => of("textDocument/didOpen").length > 0);
  expect(await service.hover(client, "big.ts", HERE)).toBeNull();
  expect(of("textDocument/didOpen").map(({ params }) => params.textDocument.uri.split("/").at(-1))).toEqual(["a.ts"]);
});

test("addresses and paths, also on Windows", () => {
  const unix = new Uris("/home/me/my project", false);
  expect(unix.toUri("src/caf\u00e9 #1.ts")).toBe("file:///home/me/my%20project/src/caf%C3%A9%20%231.ts");
  expect(unix.toPath(unix.toUri("src/caf\u00e9 #1.ts"))).toBe("src/caf\u00e9 #1.ts");
  expect(unix.toPath("file:///home/me/my%20project")).toBeNull();
  expect(unix.toPath("file:///home/me/my%20project/../other/a.ts")).toBeNull();
  expect(unix.toPath("file:///home/me/my%20project-2/a.ts")).toBeNull();
  expect(unix.toPath("file:///home/me/my%20project/..a.ts")).toBe("..a.ts");
  for (const bad of ["https://example.com/a.ts", "file://host/a.ts", "file:///%00", "file:///home/me/my%20project/a%2Fb", 3, null]) {
    expect(unix.toPath(bad)).toBeNull();
  }
  const windows = new Uris("C:\\Users\\me\\proj", true);
  expect(windows.toUri("src/a b.ts")).toBe("file:///C:/Users/me/proj/src/a%20b.ts");
  // Servers write the drive in their own ways.
  expect(windows.toPath("file:///c%3A/Users/me/proj/src/a%20b.ts")).toBe("src/a b.ts");
  expect(windows.toPath("file:///D:/Users/me/proj/a.ts")).toBeNull();

  expect(unpacked("/opt/Khula/resources/app.asar/node_modules/pyright/x.js")).toBe("/opt/Khula/resources/app.asar.unpacked/node_modules/pyright/x.js");
  expect(unpacked("C:\\K\\app.asar\\n\\tsc.exe")).toBe("C:\\K\\app.asar.unpacked\\n\\tsc.exe");
  expect(unpacked("/opt/app.asar.unpacked/n")).toBe("/opt/app.asar.unpacked/n");
});

test("through the core: trust, status, and the end of a client", async () => {
  const { server, core } = await startCore();
  const root = tempDir({ "a.ts": "export const x: string = 1;\n" });
  const client = await TestClient.connect(server);
  await client.call("project.open", { root });
  const content = "export const x: string = 1;\n";
  for (const call of [
    () => client.call("lsp.open", { path: "a.ts", content }),
    () => client.call("lsp.hover", { path: "a.ts", position: HERE }),
    () => client.call("lsp.completion", { path: "a.ts", position: HERE }),
  ]) await expect(call()).rejects.toMatchObject({ code: "untrusted" });
  await client.call("lsp.close", { path: "a.ts" });
  const off = [{ server: "typescript", state: "off" }, { server: "python", state: "off" }];
  expect(await client.call("lsp.status", {})).toEqual(off);

  await client.call("project.trust", { trusted: true });
  await expect(client.raw("lsp.hover", { path: "a.ts", position: { line: 0, column: 1 } })).rejects.toMatchObject({ code: "bad-request" });
  // Not awaited: calls take effect in their order.
  const opened = client.call("lsp.open", { path: "a.ts", content });
  const hover = await client.call("lsp.hover", { path: "a.ts", position: { line: 1, column: 14 } });
  await opened;
  expect(hover?.markdown).toContain("const x: string");
  await waitFor(() => client.of("lsp.diagnostics").some((event) => event.items[0]?.code === "2322"), SLOW);

  // A second window gets what is already known; the first one leaving changes nothing for it.
  const other = await TestClient.connect(server);
  await other.call("lsp.open", { path: "a.ts", content });
  expect(other.of("lsp.diagnostics")).toHaveLength(1);
  client.socket.close();
  expect(await other.call("lsp.definition", { path: "a.ts", position: { line: 1, column: 14 } })).toHaveLength(1);

  await other.call("project.trust", { trusted: false });
  expect(await other.call("lsp.status", {})).toEqual(off);
  expect(other.of("lsp.diagnostics").at(-1)).toEqual({ path: "a.ts", items: [] });
  await expect(other.call("lsp.definition", { path: "a.ts", position: HERE })).rejects.toMatchObject({ code: "untrusted" });
  await core.shutdown();
}, SLOW * 2);
