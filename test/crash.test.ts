/** The core is killed while it works, as by a power cut, and started again. */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import type { RunningServer } from "../src/core/server.ts";
import { tempDir, TestClient, waitFor } from "./workspace/helpers.ts";

const MAIN = fileURLToPath(new URL("../src/core/main.ts", import.meta.url));

async function start(dataDir: string, project: string): Promise<{ client: TestClient; kill: () => Promise<void> }> {
  const env = { ...process.env, KHULA_DATA_DIR: dataDir };
  const child: ChildProcess = spawn(process.execPath, ["--no-warnings", MAIN, project], { env, stdio: ["ignore", "pipe", "inherit"] });
  const gone = new Promise<void>((resolve) => child.on("exit", () => resolve()));
  const kill = async () => { child.kill("SIGKILL"); await gone; };
  onTestFinished(kill);
  const url = await new Promise<URL>((resolve, reject) => {
    let output = "";
    child.stdout!.on("data", (data) => {
      output += data;
      const found = /http:\S+/.exec(output);
      if (found) resolve(new URL(found[0]));
    });
    child.on("exit", () => reject(new Error(`The core did not start: ${output}`)));
  });
  const client = await TestClient.connect({ origin: url.origin, token: url.hash.replace("#token=", "") } as RunningServer);
  client.socket.on("error", () => {});
  return { client, kill };
}

/** Long enough that writing it takes a moment. The end tells whether all of it is there. */
const body = (n: number): string => `start ${n}\n${"x".repeat(200_000)}\nend ${n}\n`;
const numberIn = (text: string): number => {
  const [, from, to] = /^start (\d+)\nx{200000}\nend (\d+)\n$/.exec(text) ?? [];
  expect(from).toBeDefined();
  expect(from).toBe(to);
  return Number(from);
};

test("a kill loses no saved file, and no text that was kept", async () => {
  const project = tempDir({ "a.txt": body(0) });
  const dataDir = path.join(tempDir(), "data");
  let saved = 0;
  let kept = -1;
  for (let round = 0; round < 5; round++) {
    const { client, kill } = await start(dataDir, project);
    let n = numberIn(readFileSync(path.join(project, "a.txt"), "utf8"));
    expect(n).toBeGreaterThanOrEqual(saved);
    const drafts = await client.call("draft.list", {});
    if (kept >= 0) expect(numberIn(drafts[0]!.content)).toBeGreaterThanOrEqual(kept);

    let dead = false;
    const work = (async () => {
      while (!dead) {
        n++;
        await Promise.race([Promise.all([
          client.call("fs.write", { path: "a.txt", content: body(n) }).then(() => { saved = n; }),
          client.call("draft.save", { path: "b.txt", content: body(n), version: "" }).then(() => { kept = n; }),
        ]), sleep(1_000)]);
      }
    })();
    await sleep(40 + round * 57);
    await kill();
    dead = true;
    await work;
  }
  expect(saved).toBeGreaterThan(0);
  expect(numberIn(readFileSync(path.join(project, "a.txt"), "utf8"))).toBeGreaterThanOrEqual(saved);
}, 60_000);

/** Answers with a sentence and one edit, for ever. */
async function startModel(): Promise<{ baseUrl: string; seen: () => number }> {
  let count = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req);
    const n = ++count;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (choices: object[], extra = {}) => res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices, ...extra })}\n\n`);
    send([{ index: 0, delta: { role: "assistant", content: `Step ${n}.` }, finish_reason: null }]);
    send([{ index: 0, delta: { tool_calls: [{ index: 0, id: `call_${n}`, type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "a.txt", content: body(n) }) } }] }, finish_reason: null }]);
    send([{ index: 0, delta: {}, finish_reason: "tool_calls" }]);
    send([], { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => { server.closeAllConnections(); server.close(); });
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen: () => count };
}

test("a kill in the middle of the agent's work leaves a session that goes on", async () => {
  const project = tempDir({ "a.txt": body(0) });
  const dataDir = path.join(tempDir(), "data");
  mkdirSync(dataDir);
  const model = await startModel();
  writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify({ model: { provider: "openai-compatible", model: "m", baseUrl: model.baseUrl } }));
  let id = "";
  let shown: { id: string; type: string; text?: string }[] = [];
  for (let round = 0; round < 5; round++) {
    const { client, kill } = await start(dataDir, project);
    if (id) {
      const { transcript, running } = await client.call("session.open", { id });
      expect(running).toBe(false);
      expect(transcript.filter((item) => item.type === "tool" && item.status === "running")).toEqual([]);
      // Everything that was on screen is there, but for the last message.
      const there = new Set(transcript.map((item) => item.id));
      const lost = shown.filter((item) => !there.has(item.id));
      expect(lost.length === 0 || (lost.length === 1 && lost[0] === shown.at(-1))).toBe(true);
      shown = transcript;
    } else {
      await client.call("project.trust", { trusted: true });
      ({ id } = await client.call("session.create", {}));
      await client.call("session.setMode", { id, mode: "auto-edit" });
    }
    const before = model.seen();
    await client.call("session.send", { id, text: `Round ${round}` });
    const end = Date.now() + 10_000;
    while (model.seen() < before + 3 && Date.now() < end) await sleep(5);
    await sleep(round * 13);
    await kill();
    // The vendor's rule: it would refuse a history that a crash broke.
    expect(model.seen()).toBeGreaterThanOrEqual(before + 3);
    const items = new Map(shown.map((item) => [item.id, item]));
    for (const { item } of client.of("session.item")) items.set(item.id, item as typeof shown[number]);
    shown = [...items.values()];
    numberIn(readFileSync(path.join(project, "a.txt"), "utf8"));
  }
  const { client } = await start(dataDir, project);
  await client.call("session.open", { id });
  await client.call("session.undo", { id, scope: "all" });
  expect(numberIn(readFileSync(path.join(project, "a.txt"), "utf8"))).toBe(0);
}, 60_000);

test("drafts: no copy of secrets, and gone when dropped", async () => {
  const project = tempDir({ "a.txt": "a" });
  const dataDir = path.join(tempDir(), "data");
  const { client } = await start(dataDir, project);
  await client.call("draft.save", { path: "src/../a.txt", content: "b", version: "v" });
  await client.call("draft.save", { path: ".env", content: "TOKEN=hush", version: "" });
  await client.call("draft.save", { path: "notes.txt", content: "-----BEGIN PRIVATE KEY-----", version: "" });
  await expect(client.call("draft.save", { path: "../x.txt", content: "b", version: "" })).rejects.toMatchObject({ code: "outside-project" });
  expect(await client.call("draft.list", {})).toMatchObject([{ path: "a.txt", content: "b", version: "v" }]);
  const dir = path.join(dataDir, "drafts");
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  expect(files).toHaveLength(1);
  // A text that turns into a secret takes the older copy with it.
  await client.call("draft.save", { path: "a.txt", content: "-----BEGIN PRIVATE KEY-----", version: "v" });
  expect(await client.call("draft.list", {})).toEqual([]);
  writeFileSync(path.join(files[0]!.parentPath, files[0]!.name), "{ damaged");
  expect(await client.call("draft.list", {})).toEqual([]);
  expect(existsSync(path.join(files[0]!.parentPath, files[0]!.name))).toBe(true);
}, 30_000);

test("what a crash left next to a file is not shown, and is removed when it is old", async () => {
  const project = tempDir({ "a.txt": "a", ".khula-0123456789ab.tmp": "half", ".khula-ba9876543210.tmp": "half", ".khula-mine.tmp": "mine" });
  const old = new Date(Date.now() - 2 * 3_600_000);
  utimesSync(path.join(project, ".khula-0123456789ab.tmp"), old, old);
  const { client } = await start(path.join(tempDir(), "data"), project);
  const names = (await client.call("fs.list", { path: "" })).map((entry) => entry.name);
  expect(names).toEqual([".khula-mine.tmp", "a.txt"]);
  expect(await client.call("search.files", { query: "khula" })).toEqual([".khula-mine.tmp"]);
  await waitFor(() => !existsSync(path.join(project, ".khula-0123456789ab.tmp")));
  expect(existsSync(path.join(project, ".khula-ba9876543210.tmp"))).toBe(true);
}, 30_000);
