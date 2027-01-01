import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from "node:fs";
import { request } from "node:http";
import { networkInterfaces } from "node:os";
import { connect } from "node:net";
import path from "node:path";
import { expect, test } from "vitest";
import { WebSocket } from "ws";
import { git, initRepo, startCore, tempDir, TestClient, waitFor } from "./helpers.ts";

const KEY = "sk-test-0123456789";

/** fetch() would tidy up the path and refuse to set Host. */
function get(port: number, target: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port, path: target, headers }, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode!, body, headers: res.headers }));
    }).on("error", reject).end();
  });
}

function closeCode(socket: WebSocket): Promise<number> {
  return new Promise((resolve) => {
    socket.on("close", resolve);
    socket.on("error", () => {});
  });
}

test("serves the window with a strict policy, and nothing outside its folder", async () => {
  const parent = tempDir({ "ui/index.html": "hello", "ui/a.js": "1", "secret.txt": "secret", "ui-other/x.txt": "secret" });
  symlinkSync(path.join(parent, "secret.txt"), path.join(parent, "ui/link.txt"));
  mkdirSync(path.join(parent, "ui/dir"));
  const { server } = await startCore({ uiDir: path.join(parent, "ui") });
  const index = await get(server.port, "/?load=1");
  expect(index).toMatchObject({ status: 200, body: "hello" });
  expect(index.headers["content-security-policy"]).toMatch(/default-src 'none'; script-src 'self';/);
  expect((await get(server.port, "/a.js")).headers["content-type"]).toMatch(/javascript/);
  for (const bad of ["/../secret.txt", "/%2e%2e/secret.txt", "/..%2fsecret.txt", "/..%5csecret.txt", "/../ui-other/x.txt",
    "/link.txt", "/dir", "//etc/passwd", "/%00", "/%zz", "/nope", "/a.js/x"]) {
    const answer = await get(server.port, bad);
    expect([bad, answer.status]).toEqual([bad, 404]);
    expect(answer.body).not.toMatch(/secret$/);
  }
});

test("checks Host and Origin", async () => {
  const { server } = await startCore();
  const host = `127.0.0.1:${server.port}`;
  expect((await get(server.port, "/", { Host: `evil.example:${server.port}` })).status).toBe(403);
  expect((await get(server.port, "/", { Host: `localhost:${server.port}` })).status).toBe(403);
  expect((await get(server.port, "/", { Origin: "http://evil.example" })).status).toBe(403);
  const attempts: [string, Record<string, string>][] = [
    ["ws", { Origin: "http://evil.example" }],
    ["ws", { Origin: "null" }],
    ["ws", { Origin: `http://127.0.0.1:${server.port + 1}` }],
    ["ws", {}],
    ["ws", { Origin: server.origin, Host: "evil.example" }],
    ["other", { Origin: server.origin }],
  ];
  for (const [target, headers] of attempts) {
    const socket = new WebSocket(`ws://${host}/${target}`, { headers });
    let opened = false;
    socket.on("open", () => { opened = true; });
    await closeCode(socket);
    expect([headers, opened]).toEqual([headers, false]);
  }
});

test("listens on this machine only", async (context) => {
  const { server } = await startCore();
  // macOS answers on no other loopback address, so there the one that others would use.
  const other = process.platform === "linux" ? "127.0.0.2"
    : Object.values(networkInterfaces()).flat().find((address) => address?.family === "IPv4" && !address.internal)?.address;
  if (!other) return context.skip();
  const socket = connect(server.port, other);
  await expect(new Promise((resolve, reject) => socket.on("connect", resolve).on("error", reject))).rejects.toMatchObject({ code: "ECONNREFUSED" });
});

test("a connection without the right token is closed and told nothing", async () => {
  const { server } = await startCore({ authTimeoutMs: 150 });
  expect(server.token).toMatch(/^[\w-]{43}$/);
  const first = async (message: string | null) => {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, { origin: server.origin });
    const received: string[] = [];
    socket.on("message", (data) => received.push(data.toString()));
    socket.on("open", () => { if (message !== null) socket.send(message); });
    return [await closeCode(socket), received];
  };
  const refused = [1008, []];
  expect(await first(`{"token":"${"x".repeat(43)}"}`)).toEqual(refused);
  expect(await first(`{"token":"${server.token.slice(0, -1)}"}`)).toEqual(refused);
  expect(await first(`{"token":null}`)).toEqual(refused);
  expect(await first(`{"id":1,"method":"settings.get","params":{}}`)).toEqual(refused);
  expect(await first("not json")).toEqual(refused);
  expect(await first(null)).toEqual(refused);
});

test("validates requests and hides internals", async () => {
  const { server } = await startCore({ env: { ANTHROPIC_API_KEY: KEY } });
  const client = await TestClient.connect(server);
  const bad = { code: "bad-request" };
  await expect(client.raw("nope", {})).rejects.toMatchObject(bad);
  await expect(client.raw("constructor", {})).rejects.toMatchObject(bad);
  await expect(client.raw("project.open", {})).rejects.toMatchObject(bad);
  await expect(client.raw("project.open", { root: "relative" })).rejects.toMatchObject(bad);
  await expect(client.raw("terminal.create", { cols: 0, rows: 1e9 })).rejects.toMatchObject(bad);
  await expect(client.raw("settings.setModel", { provider: "openai-compatible", model: "m", baseUrl: "file:///x" })).rejects.toMatchObject(bad);
  await expect(client.raw("fs.list", { path: "" })).rejects.toMatchObject({ code: "no-project" });
  await expect(client.raw("session.stop", { id: "x" })).rejects.toMatchObject({ code: "failed", message: "Provider said no to [key removed]" });
  expect(client.frames.join()).not.toMatch(/ at .*\.ts/);
  client.socket.send("not json");
  expect(await closeCode(client.socket)).toBe(1008);
});

test("keys can be set and are never sent back or written down", async () => {
  const { server, agent, dataDir } = await startCore();
  const client = await TestClient.connect(server);
  expect((await client.call("settings.get", {})).keyedServers).toEqual([]);
  const settings = await client.call("settings.setKey", { provider: "anthropic", key: `${KEY}\n` });
  expect(settings).toMatchObject({ keyedServers: ["https://api.anthropic.com"], keysPersisted: false });
  expect(agent.deps().secrets.get({ provider: "anthropic" })).toBe(KEY);
  await client.call("settings.setModel", { provider: "anthropic", model: "other" });
  await client.call("settings.get", {});
  expect(client.frames.join()).not.toContain(KEY);
  for (const file of readdirSync(dataDir)) expect(readFileSync(path.join(dataDir, file), "utf8")).not.toContain(KEY);
  expect((await client.call("settings.setKey", { provider: "anthropic", key: "" })).keyedServers).toEqual([]);
});

test("an untrusted project runs nothing", async () => {
  const root = tempDir({ "a.txt": "a", "CLAUDE.md": "rules" });
  initRepo(root);
  git(root, "config", "core.fsmonitor", `touch ${root}/ran #`);
  const { server, agent } = await startCore();
  const client = await TestClient.connect(server);
  const info = await client.call("project.open", { root });
  expect(info).toEqual({ root, tooWide: null, name: path.basename(root), trusted: false, instructionsFile: "CLAUDE.md", hooks: [], sandbox: { on: false, network: false }, rules: { allow: [], deny: [] } });
  expect(await client.call("git.status", {})).toEqual({ isRepo: false, branch: null, upstream: null, files: [], operation: null });
  const refused = { code: "untrusted" };
  await expect(client.call("git.diff", { path: "a.txt", staged: false })).rejects.toMatchObject(refused);
  await expect(client.call("git.stage", { paths: ["a.txt"] })).rejects.toMatchObject(refused);
  await expect(client.call("git.unstage", { paths: ["a.txt"] })).rejects.toMatchObject(refused);
  await expect(client.call("git.commit", { message: "x" })).rejects.toMatchObject(refused);
  const id = "a".repeat(40);
  await expect(client.call("git.pull", { merge: true })).rejects.toMatchObject(refused);
  await expect(client.call("git.log", {})).rejects.toMatchObject(refused);
  await expect(client.call("git.show", { id })).rejects.toMatchObject(refused);
  await expect(client.call("git.commitDiff", { id, path: "a.txt" })).rejects.toMatchObject(refused);
  await expect(client.call("git.take", { path: "a.txt", side: "incoming" })).rejects.toMatchObject(refused);
  await expect(client.call("git.continue", {})).rejects.toMatchObject(refused);
  await expect(client.call("git.abort", {})).rejects.toMatchObject(refused);
  await expect(client.call("terminal.create", { cols: 80, rows: 24 })).rejects.toMatchObject(refused);
  expect(existsSync(path.join(root, "ran"))).toBe(false);
  expect((await client.call("fs.read", { path: "a.txt" })).content).toBe("a");

  expect((await client.call("project.trust", { trusted: true })).trusted).toBe(true);
  expect((await client.call("git.status", {})).isRepo).toBe(true);
  await agent.deps().addAllowRule("npm test");
  await agent.deps().addAllowRule("npm test");
  expect((await client.call("project.get", {}))?.rules.allow).toEqual(["npm test"]);
  expect(readdirSync(root).filter((name) => /khula/i.test(name))).toEqual([]);
});

test("terminals work, hide secrets, and end with trust, project and client", async () => {
  process.env.KHULA_TEST_VARIABLE = "leak";
  process.env.OPENAI_API_KEY = KEY;
  const root = tempDir({ "a.txt": "" });
  const { server } = await startCore();
  const client = await TestClient.connect(server);
  const other = await TestClient.connect(server);
  await client.call("project.open", { root });
  await client.call("project.trust", { trusted: true });
  const windows = process.platform === "win32";
  const output = () => client.of("terminal.data").map((e) => e.data).join("");

  const { id } = await client.call("terminal.create", { cols: 200, rows: 24 });
  await client.call("terminal.resize", { id, cols: 180, rows: 30 });
  await client.call("terminal.write", { id, data: windows
    ? "gci env: | % { $_.Name + '=' + $_.Value }; echo cols=$($Host.UI.RawUI.WindowSize.Width); echo $PWD.Path; echo ('do' + 'ne')\r"
    : "env; echo cols=$(tput cols) pid=$$; pwd; echo do''ne\r" });
  await waitFor(() => output().includes("done"), 20_000);
  expect(output()).toContain(root);
  expect(output()).toContain("cols=180");
  expect(output()).not.toContain(KEY);
  expect(output()).not.toContain("KHULA_");
  delete process.env.KHULA_TEST_VARIABLE;
  delete process.env.OPENAI_API_KEY;
  await expect(other.call("terminal.write", { id, data: "x" })).rejects.toMatchObject({ code: "not-found" });

  await client.call("project.trust", { trusted: false });
  await waitFor(() => client.of("terminal.exit").some((e) => e.id === id));
  await client.call("project.trust", { trusted: true });
  const second = await client.call("terminal.create", { cols: 80, rows: 24 });
  await client.call("project.open", { root: tempDir() });
  await waitFor(() => client.of("terminal.exit").some((e) => e.id === second.id));

  await client.call("project.trust", { trusted: true });
  await client.call("terminal.create", { cols: 80, rows: 24 });
  await client.call("terminal.write", { id: (await client.call("terminal.create", { cols: 80, rows: 24 })).id, data: windows ? "echo shell=$PID=\r" : "echo shell=$$=\r" });
  const pid = Number(await waitFor(() => /shell=(\d+)=/.exec(output())?.[1], 20_000));
  client.socket.close();
  await waitFor(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  });
}, 15_000);

test("every client hears of changes; reopening the same project keeps the work", async () => {
  const root = tempDir({ "a.txt": "a" });
  const { server, agent, dataDir } = await startCore();
  const [one, two] = [await TestClient.connect(server), await TestClient.connect(server)];
  await one.call("project.open", { root });
  const before = agent.shutdowns();
  expect((await two.call("project.open", { root: `${root}/.` })).root).toBe(root);
  expect(agent.shutdowns()).toBe(before);
  await one.call("fs.write", { path: "b.txt", content: "b" });
  await waitFor(() => two.of("fs.changed").some((e) => e.paths.includes("b.txt")));
  await two.call("project.open", { root: tempDir() });
  expect(agent.shutdowns()).toBe(before + 1);
  await expect(one.call("project.open", { root: dataDir })).rejects.toMatchObject({ code: "bad-request" });
  await expect(one.call("project.open", { root: path.join(root, "a.txt") })).rejects.toMatchObject({ code: "bad-request" });
  await expect(one.call("project.open", { root: path.join(root, "none") })).rejects.toMatchObject({ code: "not-found" });
});
