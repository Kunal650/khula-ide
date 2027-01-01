/**
 * Starts the REAL Gemini CLI, Claude Code, Codex and opencode through Khula's core, as the buttons in Settings do,
 * up to their sign-in. Nobody is signed in, so it costs nothing.
 *   npm run build && node test/real/agents.mjs
 */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const LIMIT_MS = 150_000;
const AGENTS = [
  ["Gemini CLI", ["-y", "@google/gemini-cli", "--acp"]],
  ["Gemini with a key", ["-y", "@google/gemini-cli", "--acp"], { GEMINI_API_KEY: "not-a-real-key" }],
  ["Claude Code", ["-y", "@agentclientprotocol/claude-agent-acp"]],
  ["Codex", ["-y", "@agentclientprotocol/codex-acp"]],
  ["opencode", ["-y", "opencode-ai", "acp"]],
].filter(([name]) => !process.argv[2] || name.includes(process.argv[2]));

const dir = await mkdtemp(path.join(tmpdir(), "khula-agents-"));
const root = path.join(dir, "project");
await mkdir(root);
const core = spawn(process.execPath, [fileURLToPath(new URL("../../dist/core/main.js", import.meta.url)), root], {
  env: { ...process.env, KHULA_DATA_DIR: path.join(dir, "data") }, stdio: ["ignore", "pipe", "inherit"],
});
const url = await new Promise((resolve, reject) => {
  let output = "";
  core.stdout.on("data", (chunk) => { const found = (output += chunk).match(/http:\S+/); if (found) resolve(new URL(found[0])); });
  core.on("exit", () => reject(new Error("The core ended.")));
});
const socket = new WebSocket(`ws://${url.host}/ws`, { origin: url.origin });
const waiting = new Map();
const watching = new Map();
let next = 0;
const call = (method, params) => new Promise((resolve, reject) => {
  waiting.set(++next, { resolve, reject });
  socket.send(JSON.stringify({ id: next, method, params }));
});
await new Promise((ready) => {
  socket.on("open", () => socket.send(JSON.stringify({ token: new URLSearchParams(url.hash.slice(1)).get("token") })));
  socket.on("message", (raw) => {
    const frame = JSON.parse(raw);
    if (frame.event === "ready") return ready();
    if (frame.event) return watching.get(frame.data?.sessionId)?.(frame);
    const { resolve, reject } = waiting.get(frame.id);
    if (frame.ok) resolve(frame.result); else reject(new Error(frame.error.message));
  });
});
await call("project.trust", { trusted: true });

let failed = false;
for (const [name, args, env = {}] of AGENTS) {
  const started = Date.now();
  await call("settings.saveAgent", { config: { name, command: "npx", args, env, secretNames: [] } });
  const { id } = await call("session.create", { agent: name });
  const result = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), LIMIT_MS);
    const done = (text) => { clearTimeout(timer); resolve(text); };
    watching.set(id, ({ event, data }) => {
      const question = event === "session.status" && data.pending.find(({ about }) => about === "sign-in");
      if (question) return done(`asks to sign in: ${question.options.map(({ label }) => label).join(", ")}`);
      if (event !== "session.item") return;
      if (data.item.type === "assistant" && data.item.text) return done(`says: ${data.item.text}`);
      if (data.item.type === "notice" && data.item.level === "error") return done(data.item.text);
    });
    void call("session.send", { id, text: "Say hello." });
  });
  failed ||= result === null || /could not start/.test(result);
  console.log(`${result === null ? "FAIL" : "ok  "}  ${name}, ${Math.round((Date.now() - started) / 1000)} s: ${(result ?? "no answer").slice(0, 400)}`);
  for (const { summary } of await call("session.activity", { id })) console.log(`        ${summary.slice(0, 300)}`);
  await call("session.delete", { id }).catch(() => {});
}
core.kill();
process.exit(failed ? 1 : 0);
