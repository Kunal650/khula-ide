/**
 * Lets a REAL model fix the bug in the sample project, through Khula's own core.
 *   npm run build && node test/real/run.mjs <model> [server address] [png file]
 * With a picture, the model is also asked what it shows. Without an address the model is Claude. Keys come from ANTHROPIC_API_KEY or
 * OPENAI_API_KEY (with OPENAI_BASE_URL). Everything the agent asks for is
 * allowed, in a new temporary folder. Hosted models cost money.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { makeSample } from "../../src/core/sample.ts";

const [model, baseUrl, picture] = process.argv.slice(2);
if (!model) {
  console.error("Usage: node test/real/run.mjs <model> [server address]");
  process.exit(2);
}
const TASK = "The basket total is wrong when there is more than one of an item. Find out why, fix it, and run the tests with: node --test";
const started = Date.now();
const say = (text) => console.log(`${String(Math.round((Date.now() - started) / 1000)).padStart(5)} s  ${text}`);

const dir = await mkdtemp(path.join(tmpdir(), "khula-real-"));
const { root } = await makeSample(path.join(dir, "basket"));
const test = await readFile(path.join(root, "basket.test.mjs"), "utf8");
const core = spawn(process.execPath, [fileURLToPath(new URL("../../dist/core/main.js", import.meta.url)), root], {
  env: { ...process.env, KHULA_DATA_DIR: path.join(dir, "data") }, stdio: ["ignore", "pipe", "inherit"],
});
let failed = true;
try {
  const url = await new Promise((resolve, reject) => {
    let output = "";
    core.stdout.on("data", (chunk) => { output += chunk; const found = output.match(/http:\S+/); if (found) resolve(new URL(found[0])); });
    core.on("exit", () => reject(new Error("The core ended.")));
  });
  const socket = new WebSocket(`ws://${url.host}/ws`, { origin: url.origin });
  const waiting = new Map();
  let next = 0;
  const call = (method, params) => new Promise((resolve, reject) => {
    waiting.set(++next, { resolve, reject });
    socket.send(JSON.stringify({ id: next, method, params }));
  });
  const answered = new Set();
  const printed = new Set();
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  let ready;
  const connected = new Promise((resolve) => { ready = resolve; });
  let working = false;
  socket.on("open", () => socket.send(JSON.stringify({ token: new URLSearchParams(url.hash.slice(1)).get("token") })));
  socket.on("message", (raw) => {
    const frame = JSON.parse(raw);
    if (frame.event === "ready") return ready();
    if (frame.id) {
      const { resolve, reject } = waiting.get(frame.id);
      return frame.error ? reject(new Error(frame.error.message)) : resolve(frame.result);
    }
    if (frame.event === "session.item") {
      const { item } = frame.data;
      const key = `${item.id} ${item.status ?? ""}`;
      if (item.status === "running" || printed.has(key)) return;
      printed.add(key);
      if (item.type === "tool") say(`${item.title}: ${item.status}`);
      else if (item.text) say(`${item.type}: ${item.text.trim()}`);
    }
    if (frame.event === "session.status") {
      const { sessionId, running, pending } = frame.data;
      for (const request of pending) {
        if (answered.has(request.id)) continue;
        answered.add(request.id);
        void call("session.reply", { id: sessionId, requestId: request.id, reply: { decision: "allow" } });
      }
      if (working && !running) finish(frame.data);
      working = running;
    }
  });
  await connected;
  await call("project.trust", { trusted: true });
  await call("settings.setModel", baseUrl ? { provider: "openai-compatible", model, baseUrl } : { provider: "anthropic", model });
  const { id } = await call("session.create", {});
  await call("session.send", { id, text: TASK });
  const { usage } = await finished;
  say(`Tokens: ${JSON.stringify(usage)}`);
  assert.equal(await readFile(path.join(root, "basket.test.mjs"), "utf8"), test, "the test itself must not be changed");
  await writeFile(path.join(root, "check.mjs"), 'import { total } from "./basket.mjs";\nif (total([{ price: 3, quantity: 5 }, { price: 1, quantity: 2 }]) !== 17) process.exit(1);\n');
  execFileSync(process.execPath, ["check.mjs"], { cwd: root });
  execFileSync(process.execPath, ["--test"], { cwd: root });
  say("The bug is fixed and the tests pass.");
  if (picture) {
    const seen = new Promise((resolve) => { finish = resolve; });
    const { id: other } = await call("session.create", {});
    await call("session.send", { id: other, text: "What does this picture show? Answer in one sentence.", images: [{ type: "image/png", data: (await readFile(picture)).toString("base64") }] });
    await seen;
  }
  failed = false;
  socket.close();
} finally {
  core.kill();
  if (failed) console.error(`Failed. The folder is kept: ${dir}`);
}
