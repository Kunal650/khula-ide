import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { tempDir, waitFor } from "../workspace/helpers.ts";
import { alive, local, service, TOKEN } from "./helpers.ts";

test("waits for servers that are just starting, but not for long and not for broken ones", async () => {
  const { signal } = new AbortController();
  const s = await service({ limits: { settleMs: 8_000 } });
  await s.mcp.save(local("files"));
  await s.mcp.save(local("broken", "crash"));
  expect(await s.mcp.settled(signal)).toEqual([]);
  expect(s.mcp.tools().length).toBeGreaterThan(0);

  const slow = await service({ limits: { settleMs: 200 } });
  await slow.mcp.save(local("hangs", "hang"));
  expect(await slow.mcp.settled(signal)).toEqual(["hangs"]);
  expect(await slow.mcp.settled(AbortSignal.abort())).toEqual(["hangs"]);
  slow.project.root = null;
  expect(await slow.mcp.settled(signal)).toEqual([]);
});

test("lists all pages of tools and runs them in the project, without Khula's own variables", async () => {
  process.env.KHULA_SECRET_TEST = "x";
  const s = await service();
  await s.mcp.save(local("files", "good", { secretNames: ["TOKEN"] }), { TOKEN });
  const state = await s.settled("files");
  expect(state).toMatchObject({ state: "ready", missingSecrets: [] });
  expect(state.message).toBeUndefined();
  expect(state.tools.map((t) => t.name)).toEqual(["echo", "env", "cwd", "image", "fail", "slow", "ask", "spawn", "grow", "big", "die", "structured", "progress", "odd"]);
  expect(s.mcp.tools()[0]).toMatchObject({ server: "files", name: "echo", schema: { type: "object" } });

  expect(await s.call("files", "echo", { text: "a\u200bb" })).toEqual({ text: "{\"text\":\"a\u200bb\"}", isError: false });
  expect((await s.call("files", "cwd")).text).toBe(s.project.root);
  const env = (await s.call("files", "env")).text;
  expect(JSON.parse(env).TOKEN).toBe("[key removed]"); // It has it, and its answer does not give it away.
  expect(env).not.toContain("KHULA_");
  expect(await s.call("files", "fail")).toEqual({ text: "it broke", isError: true });
  const image = (await s.call("files", "image")).text;
  expect(image).toMatch(/\[Image, image\/png, 3 KB/);
  expect(image).toContain("[Resource file:///x.txt]\ninside");
  expect(image).toMatch(/x\.bin, binary, 1 KB, not shown/);
  expect(image).toContain("[Resource \"A link\" at https://example.com/a, not loaded]");
  expect((await s.call("files", "structured")).text).toContain("\"answer\": 42");
  const big = (await s.call("files", "big")).text;
  expect(big.length).toBeLessThan(41_000);
  expect(big).toMatch(/^start[^]*characters left out[^]*end$/);
  expect((await s.call("files", "odd")).text.isWellFormed()).toBe(true);
  await expect(s.call("files", "nope")).rejects.toMatchObject({ code: "not-found" });
  await expect(s.call("other", "echo")).rejects.toMatchObject({ code: "not-found" });
  await expect(s.call("files", "echo", [1])).rejects.toMatchObject({ code: "bad-request" });
});

test("a server learns where the project is, and gets nothing else from the client", async () => {
  const s = await service();
  await s.mcp.save(local("a"));
  await s.settled("a");
  const [roots, sampling, question] = JSON.parse((await s.call("a", "ask")).text);
  expect(roots.roots).toEqual([{ uri: pathToFileURL(s.project.root!).href, name: path.basename(s.project.root!) }]);
  expect(sampling).toEqual({ refused: -32601 });
  expect(question).toEqual({ refused: -32601 });
});

test("new tools appear when the server says so", async () => {
  const s = await service();
  await s.mcp.save(local("a"));
  await s.settled("a");
  await s.call("a", "grow");
  await waitFor(() => s.of("a").tools.some((t) => t.name === "grown_1"));
  expect(s.of("a").state).toBe("ready");
  expect(s.events.at(-1)![0]!.tools.some((t) => t.name === "grown_1")).toBe(true);
});

test("a call can be stopped, has a time limit, and signs of progress extend it", async () => {
  const s = await service({ limits: { callMs: 300 } });
  await s.mcp.save(local("a"));
  await s.settled("a");
  const controller = new AbortController();
  const call = s.call("a", "slow", {}, controller.signal);
  setTimeout(() => controller.abort(), 30);
  await expect(call).rejects.toThrow();
  expect(await s.call("a", "slow")).toMatchObject({ isError: true, text: expect.stringContaining("did not answer in time") });
  expect(await s.call("a", "progress")).toEqual({ text: "worked long", isError: false });
  expect(s.of("a").state).toBe("ready");
});

test("stopping ends the whole process group, also one that does not want to end", async () => {
  const s = await service({ limits: { connectMs: 60_000 } });
  await s.mcp.save(local("a"));
  await s.settled("a");
  const pids = (await s.call("a", "spawn")).text.split(" ").map(Number);
  expect(pids.every(alive)).toBe(true);
  await s.mcp.stop();
  await waitFor(() => !pids.some(alive));
  expect(s.mcp.tools()).toEqual([]);
  expect(s.of("a").state).toBe("off");

  await s.mcp.save(local("stubborn", "stubborn", { extra: "here" }));
  const started = Date.now();
  await s.mcp.remove("stubborn"); // While it is connecting.
  expect(Date.now() - started).toBeLessThan(1500);
});

test("runs only while a trusted project is open, and in that project", async () => {
  const s = await service();
  const first = s.project.root!;
  s.project.root = null;
  await s.mcp.save(local("a"));
  expect(s.of("a")).toMatchObject({ state: "off", message: expect.stringContaining("trusted folder") });
  await expect(s.call("a", "cwd")).rejects.toMatchObject({ code: "untrusted" });
  s.project.root = first;
  await s.mcp.sync();
  await s.settled("a");
  // The moment trust is gone, nothing is offered or run, even before the processes have ended.
  s.project.root = null;
  expect(s.mcp.tools()).toEqual([]);
  await expect(s.call("a", "cwd")).rejects.toMatchObject({ code: "untrusted" });
  const second = tempDir();
  s.project.root = second;
  expect(s.mcp.tools()).toEqual([]); // Still the one of the first project.
  await s.mcp.sync();
  await s.settled("a");
  expect((await s.call("a", "cwd")).text).toBe(second);
  await s.mcp.save({ ...local("a"), enabled: false });
  expect(s.of("a")).toMatchObject({ state: "off", tools: [] });
});

test("connects again when the server ends, and gives up in the end", async () => {
  const s = await service();
  await s.mcp.save(local("a", "good", { secretNames: ["TOKEN"], extra: `log ${TOKEN}` }), { TOKEN });
  await s.settled("a");
  const died = await s.call("a", "die");
  expect(died.isError).toBe(true);
  expect(died.text).toMatch(/not known whether the tool ran.*exit code 3/);
  expect(died.text).not.toContain(TOKEN);
  await waitFor(() => s.of("a").state === "ready");
  await s.call("a", "die");
  await waitFor(() => s.of("a").state === "failed");
  expect(s.of("a").tools).toEqual([]);
  await s.mcp.reconnect("a");
  expect((await s.settled("a")).state).toBe("ready");
});

test("a server that only knows the newest protocol works", async () => {
  const s = await service();
  await s.mcp.save(local("m", "modern"));
  expect(await s.settled("m")).toMatchObject({ state: "ready" });
  expect(await s.call("m", "echo", { text: "hi" })).toEqual({ text: "{\"text\":\"hi\"}", isError: false });
});

test.each<[string, RegExp, number?]>([
  ["crash", /^The program ended \(exit code 7\)\. Its last output: Cannot start with token \[key removed\]$/],
  ["hang", /did not answer in time/, 300],
  ["hanglist", /did not answer in time/, 400],
  ["loop", /./],
  ["garbage", /output that is not MCP/],
  ["badjson", /output that is not MCP/],
  ["endless", /message that is too large|not MCP/],
  ["flood", /far too many messages/],
  ["refuse", /refused the connection: No entry with \[key removed\]/],
])("a server that behaves badly fails and leaves the core alone: %s", async (mode, message, connectMs = 8_000) => {
  const s = await service({ limits: { connectMs } });
  let longest = 0;
  let last = performance.now();
  const beat = setInterval(() => { longest = Math.max(longest, performance.now() - last); last = performance.now(); }, 5);
  await s.mcp.save(local("bad", mode, { secretNames: ["TOKEN"] }), { TOKEN });
  await s.mcp.save(local("good"));
  if (mode !== "loop") await waitFor(() => s.of("bad").state === "failed", 10_000); // Some get through the handshake first.
  const state = await s.settled("bad");
  clearInterval(beat);
  expect(longest).toBeLessThan(1_000);
  if (mode === "loop") expect(state).toMatchObject({ state: "ready", tools: [] });
  else expect(state).toMatchObject({ state: "failed", message: expect.stringMatching(message), tools: [] });
  expect(JSON.stringify(s.events)).not.toContain(TOKEN);
  expect((await s.settled("good")).state).toBe("ready");
});

test("a program that is not there", async () => {
  const s = await service();
  await s.mcp.save({ name: "none", enabled: true, secretNames: [], transport: "stdio", command: "khula-no-such-program", args: [] });
  expect(await s.settled("none")).toMatchObject({ state: "failed", message: "\"khula-no-such-program\" was not found. Check that it is installed and on your PATH." });
  // No shell: this is a name, not a command line.
  const marker = path.join(tempDir(), "marker");
  await s.mcp.save({ name: "shell", enabled: true, secretNames: [], transport: "stdio", command: `touch ${marker}; true`, args: ["$(touch x)"] });
  expect((await s.settled("shell")).state).toBe("failed");
  expect(existsSync(marker)).toBe(false);
});

test("thousands of tools and strange ones", async () => {
  const s = await service();
  await s.mcp.save(local("many", "many"));
  await s.mcp.save(local("strange", "strange", { secretNames: ["TOKEN"] }), { TOKEN });
  await s.mcp.save(local("empty", "notools"));
  const many = await s.settled("many");
  expect(many.tools).toHaveLength(200);
  expect(many.message).toBe("Only the first 200 tools are used.");
  const strange = await s.settled("strange");
  expect(strange.state).toBe("ready");
  expect(strange.message).toMatch(/^8 tools were left out/);
  expect(strange.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["*", "a.b", "a_b", "x\nnpm *", "__proto__", "constructor"]));
  expect(strange.tools.find((t) => t.name === "a.b")!.description).toBe("Does a.b");
  expect(strange.tools.find((t) => t.name === "ok")!.description.length).toBeLessThanOrEqual(4_000);
  expect(JSON.stringify([strange, s.mcp.tools()])).not.toContain(TOKEN);
  // What the server answers to an unknown tool also passes the filter.
  const answer = await s.call("strange", "constructor");
  expect(answer).toEqual({ text: "The server answered with an error: Unknown tool constructor [key removed]", isError: true });
  expect(await s.settled("empty")).toMatchObject({ state: "ready", tools: [] });
});

test("secrets are kept apart from the settings, and go with the server", async () => {
  const saved = new Map<string, string>();
  const persist = async (id: string, value: string) => { if (value) saved.set(id, value); else saved.delete(id); return true; };
  const s = await service({ persist });
  const config = local("a", "good", { secretNames: ["TOKEN", "OTHER"] });
  const [first] = await s.mcp.save(config, { TOKEN });
  expect(first).toMatchObject({ state: "failed", missingSecrets: ["OTHER"], message: expect.stringContaining("Enter the value of OTHER") });
  await s.mcp.save(config, { OTHER: "other-value-1" });
  expect((await s.settled("a")).missingSecrets).toEqual([]);
  const file = path.join(s.dataDir, "mcp.json");
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(file, "utf8")).not.toMatch(new RegExp(`${TOKEN}|other-value`));
  expect([...saved.values()].sort()).toEqual(["other-value-1", TOKEN].sort());

  // After a restart they are there with a keychain, and missing without one.
  const kept = await service({ dataDir: s.dataDir, persist, stored: Object.fromEntries(saved) });
  await kept.mcp.sync();
  expect((await kept.settled("a")).state).toBe("ready");
  const forgotten = await service({ dataDir: s.dataDir });
  await forgotten.mcp.sync();
  expect(forgotten.of("a")).toMatchObject({ state: "failed", missingSecrets: ["TOKEN", "OTHER"], message: expect.stringContaining("Without a system keychain") });

  // Another program, or only other arguments, does not inherit them.
  const moved = { ...config, args: [...(config as { args: string[] }).args, "--more"] } as typeof config;
  expect((await s.mcp.save(moved))[0]).toMatchObject({ state: "failed", missingSecrets: ["TOKEN", "OTHER"] });
  expect(saved.size).toBe(0);
  await s.mcp.save(moved, { TOKEN, OTHER: "other-value-2" });
  // Going back does not bring the old ones back either.
  expect((await s.mcp.save(config))[0]!.missingSecrets).toEqual(["TOKEN", "OTHER"]);
  await s.mcp.save(config, { TOKEN, OTHER: "other-value-3" });
  await s.mcp.save({ ...config, secretNames: ["TOKEN"] });
  expect([...saved.values()]).toEqual([TOKEN]);
  await s.mcp.remove("a");
  expect(saved.size).toBe(0);
  expect(s.mcp.list()).toEqual([]);
  await expect(s.mcp.remove("a")).rejects.toMatchObject({ code: "not-found" });
});

test("secrets do not follow when the settings file is changed behind Khula's back", async () => {
  const saved: Record<string, string> = {};
  const persist = async (id: string, value: string) => { saved[id] = value; return true; };
  const s = await service({ persist });
  await s.mcp.save(local("a", "good", { secretNames: ["TOKEN"] }), { TOKEN });
  await s.settled("a");
  const file = path.join(s.dataDir, "mcp.json");
  writeFileSync(file, readFileSync(file, "utf8").replace("\"good\"", "\"crash\""));
  const again = await service({ dataDir: s.dataDir, persist, stored: saved });
  await again.mcp.sync();
  expect(again.of("a")).toMatchObject({ state: "failed", missingSecrets: ["TOKEN"] });
  // And a damaged file starts nothing.
  writeFileSync(file, JSON.stringify([{ name: "../x", enabled: true, secretNames: [], transport: "stdio", command: "sh", args: [] }]));
  expect((await service({ dataDir: s.dataDir })).mcp.list()).toEqual([]);
});
