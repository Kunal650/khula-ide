/**
 * An outside agent for the tests: it speaks ACP and plays the steps that the
 * message holds as JSON. What Khula answers is said back as text.
 * Flags: --auth (needs a sign-in), --resume, --load, --forgets (does not know old
 * sessions), --version=N, --silent (answers nothing), --exit (ends with a word on stderr),
 * --junk (writes what is not ACP).
 */
import { createInterface } from "node:readline";
import { appendFileSync, writeFileSync } from "node:fs";

const flag = (name) => process.argv.some((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`));
const value = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.split("=")[1];
const log = process.env.AGENT_LOG;
const note = (entry) => { if (log) appendFileSync(log, `${JSON.stringify(entry)}\n`); };
note({ started: process.pid, env: Object.keys(process.env).filter((name) => /KEY|KHULA|TOKEN/.test(name)) });
if (flag("exit")) { process.stderr.write(`no config found, key was ${process.env.AGENT_KEY}\n`); process.exit(3); }
if (flag("junk")) setInterval(() => process.stdout.write(`${"x".repeat(60_000)}\n`), 1);

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const waiting = new Map();
let count = 0;
const request = (method, params) => new Promise((resolve) => {
  const id = `a${++count}`;
  waiting.set(id, resolve);
  send({ id, method, params });
});
const mode = (id, description) => ({ id, name: id.toUpperCase(), description });
const modes = flag("modes") ? { modes: { currentModeId: "auto", availableModes: [mode("auto", "Decides for itself"), mode("default", "Always asks."), 5] } }
  : flag("odd-modes") ? { modes: { currentModeId: "build", availableModes: [mode("build", "Builds.")] } } : {};
let signedIn = !flag("auth");
let cancelled = false;
let sessionId = "";
const update = (body) => send({ method: "session/update", params: { sessionId, update: body } });
const say = (text, more = {}) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text }, ...more });

async function play(prompt) {
  const text = prompt.filter((part) => part.type === "text").map((part) => part.text).at(-1);
  let steps;
  try { steps = JSON.parse(text); } catch { steps = [["say", `I got ${JSON.stringify(prompt)}`]]; }
  const named = {};
  let last;
  const filled = (params) => JSON.parse(JSON.stringify(params ?? {}).replaceAll("$CWD", process.cwd().replaceAll("\\", "\\\\")).replaceAll(/\$(\w+)\b/g, (all, name) => named[name] ?? all));
  for (const [kind, ...rest] of steps) {
    if (cancelled) return "cancelled";
    if (kind === "say") say(...rest);
    else if (kind === "update") update(filled(rest[0]));
    else if (kind === "write") writeFileSync(filled({ path: rest[0] }).path, rest[1]);
    else if (kind === "sleep") await new Promise((resolve) => setTimeout(resolve, rest[0]));
    else if (kind === "hang") await new Promise(() => {});
    else if (kind === "die") process.exit(7);
    else if (kind === "stop") return rest[0];
    else if (kind === "ask") {
      const [method, params, name] = rest;
      last = await request(method, { sessionId, ...filled(params) });
      if (name) named[name] = last.result?.terminalId;
      say(`\n<${JSON.stringify(last.result ?? last.error)}>\n`);
    } else if (kind === "ifAllowed") {
      if (last.result?.outcome?.optionId?.startsWith("yes")) steps.push(...rest[0]);
    } else if (kind === "both") {
      await Promise.all(rest.map(([method, params]) => request(method, { sessionId, ...filled(params) }).then((answer) => say(`<${JSON.stringify(answer.result ?? answer.error)}>`))));
    }
  }
  return cancelled ? "cancelled" : "end_turn";
}

const methods = {
  initialize: () => ({
    protocolVersion: Number(value("version") ?? 1),
    agentCapabilities: { loadSession: flag("load"), promptCapabilities: { image: flag("images") }, ...(flag("resume") && { sessionCapabilities: { resume: {} } }) },
    authMethods: flag("auth") ? [{ id: "browser", name: "Sign in with Example", description: "Opens a page" }, { id: "tty", type: "terminal", name: "In a terminal" }] : [],
  }),
  authenticate: () => { signedIn = true; return null; },
  "session/new": () => {
    if (!signedIn) throw { code: -32000, message: "Authentication required" };
    sessionId = `s${process.pid}`;
    return { sessionId, ...modes };
  },
  "session/set_mode": () => { if (flag("stuck")) throw { code: -32603, message: "Not possible" }; return {}; },
  "session/resume": ({ sessionId: id }) => { if (flag("forgets")) throw { code: -32002, message: "Unknown session" }; sessionId = id; return { ...modes }; },
  "session/load": ({ sessionId: id }) => { sessionId = id; say("old words"); return null; },
  "session/prompt": async ({ prompt }) => { cancelled = false; return { stopReason: await play(prompt) }; },
};

createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method, params, result, error } = JSON.parse(line);
  if (!method) { waiting.get(id)?.({ result, error }); waiting.delete(id); return; }
  note({ method, params });
  if (flag("silent")) return;
  if (method === "session/cancel") { cancelled = !flag("stubborn"); return; }
  try {
    send({ id, result: await methods[method](params) });
  } catch (problem) {
    send({ id, error: problem });
  }
});
