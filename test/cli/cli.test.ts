import { closeSync, mkdtempSync, openSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { parseArgs, UsageError } from "../../src/cli/args.ts";
import { questionFor, replyFrom } from "../../src/cli/ask.ts";
import { isRedirected } from "../../src/cli/console.ts";
import type { Api } from "../../src/cli/rpc.ts";
import { runTask, type Screen } from "../../src/cli/run.ts";
import { exact, oneLine, shown } from "../../src/cli/text.ts";
import type { Events, PermissionRequest } from "../../src/shared/protocol.ts";

/** Anything that a terminal would obey instead of show. */
const OBEYED = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200b]/;
const NASTY = "ok\u001b[2J\u001b]0;title\u0007\u009b1A\r\b\u202egnp\u200b";

describe("arguments", () => {
  test("a task and its options, in any order", () => {
    expect(parseArgs(["run", "fix it"])).toEqual({ task: "fix it", folder: ".", mode: "ask", resume: false });
    expect(parseArgs(["run", "--mode=plan", "fix it", "--folder", "/x", "--continue"])).toEqual({ task: "fix it", folder: "/x", mode: "plan", resume: true });
    expect(parseArgs(["run", "--", "--help me"])).toMatchObject({ task: "--help me" });
    expect(parseArgs(["run", "--agent", "Gemini CLI", "fix it"])).toMatchObject({ task: "fix it", agent: "Gemini CLI" });
    expect(parseArgs([])).toBe("help");
    expect(parseArgs(["--version"])).toBe("version");
  });

  test.each([[["go"]], [["run"]], [["run", "a", "b"]], [["run", "--mode", "yolo", "a"]], [["run", "--trust", "a"]], [["run", "--agent", "x", "--continue", "a"]], [["run", "--agent", "x", "--mode", "plan", "a"]], [["run", "a", "--folder"]], [["run", "--mode", "auto-edit"]]])("%j is refused", (args) => {
    expect(() => parseArgs(args)).toThrow(UsageError);
  });
});

describe("what the terminal is given", () => {
  test("no code that it obeys gets through", () => {
    for (const print of [shown, exact, oneLine]) expect(print(NASTY)).not.toMatch(OBEYED);
    expect(shown("a\u001b[31m")).toBe("a\u2039U+001B ESC\u203a[31m");
    expect(shown("line\r\nnext\tcell 👩‍💻 é")).toBe("line\nnext\tcell 👩‍💻 é");
    expect(exact("rm x  \nls")).toBe("rm x\u00b7\u00b7\nls");
  });

  test("every question shows all of what is approved, and nothing hidden", () => {
    const base = { id: "1", sessionId: "s" };
    const requests: PermissionRequest[] = [
      { ...base, kind: "command", command: `echo a\n${NASTY}\nlast`, reason: NASTY },
      { ...base, kind: "edit", path: NASTY, isNewFile: false, before: "", after: "", hunks: [{ index: 0, oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [`-${NASTY}`, `+${NASTY}last`] }] },
      { ...base, kind: "plan", plan: `${NASTY}last` },
      { ...base, kind: "read", path: `${NASTY}last`, reason: "name", server: NASTY },
      { ...base, kind: "web", url: `https://x/${NASTY}last`, host: NASTY, reason: NASTY },
      { ...base, kind: "mcp", server: NASTY, tool: NASTY, description: NASTY, input: { a: `${NASTY}last` } },
      { ...base, kind: "agent", about: "action", agent: "x", title: NASTY, command: `${NASTY}last`, changes: [], input: NASTY, options: [{ id: "1", label: NASTY, always: false }] },
      { ...base, kind: "agent", about: "action", agent: "x", title: "t", changes: [], input: `${NASTY}last`, options: [] },
      { ...base, kind: "agent", about: "action", agent: "x", title: "t", input: "", options: [], changes: [{ path: NASTY, isNewFile: true, outside: true, hunks: [{ index: 0, oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [`+${NASTY}last`] }] }] },
      { ...base, kind: "agent", about: "sign-in", agent: "x", title: `${NASTY}last`, changes: [], input: "", options: [] },
      { ...base, kind: "spending", spentUsd: 1, limitUsd: 1 },
    ];
    for (const request of requests) {
      const { lines } = questionFor(request);
      expect(lines.join("\n")).not.toMatch(OBEYED);
      if (request.kind === "spending") continue;
      expect(lines.join("\n")).toContain("last");
      expect(lines.join("\n")).toMatch(/Careful: it contains characters that are normally invisible/);
    }
  });

  test("only a clear yes is a yes", () => {
    for (const yes of ["y", "YES", " y "]) expect(replyFrom(yes, { always: true })).toEqual({ decision: "allow" });
    expect(replyFrom("a", { always: true })).toEqual({ decision: "allow-always" });
    for (const no of ["", "n", "No", "a "]) expect(replyFrom(no, { always: false })).toEqual({ decision: "deny" });
    for (const other of ["yes but not that file", "yy", "j", "always, except on Sunday"]) expect(replyFrom(other, { always: true })).toEqual({ decision: "deny", feedback: other });
  });

  test("another agent's question is answered with one of its own answers", () => {
    const options = [{ id: "x", label: "Always", always: true }, { id: "y", label: "Once", always: false }];
    const reply = (line: string, more = options) => replyFrom(line, { always: false, options: more });
    expect(reply("1")).toEqual({ decision: "allow", option: "x" });
    for (const once of ["2", "y", "Yes"]) expect(reply(once)).toEqual({ decision: "allow", option: "y" });
    for (const no of ["", "n", "0", "3", "12"]) expect(reply(no)).toEqual({ decision: "deny" });
    expect(reply("2 but not b.txt")).toEqual({ decision: "deny", feedback: "2 but not b.txt" });
    // No plain yes where it could mean two things, or one that lasts.
    expect(reply("y", [...options, { id: "z", label: "Other", always: false }])).toEqual({ decision: "deny" });
    expect(reply("y", options.slice(0, 1))).toEqual({ decision: "deny" });
  });
});

/** Plays the core: `turn` runs when the message has arrived. */
function fake(options: { trusted: boolean; turn: (core: { emit(event: string, data: object): void; status(more?: object): void; replies: unknown[] }) => Promise<void> }) {
  const calls: [string, unknown][] = [];
  const replies: unknown[] = [];
  let listener: (event: never, data: never) => void = () => {};
  const emit = (event: string, data: object) => listener(event as never, { sessionId: "s", ...data } as never);
  const status = (more: object = {}) => emit("session.status", {
    running: true, pending: [], processes: [], changedFiles: [],
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedCostUsd: 0 }, ...more,
  });
  const project = { root: "/p", name: "p", trusted: options.trusted, tooWide: null };
  const answers: Record<string, (params: any) => unknown> = {
    "project.open": () => project,
    "project.trust": ({ trusted }) => ({ ...project, trusted }),
    "settings.get": () => ({ model: { model: "m" } }),
    "session.create": () => ({ id: "s", transcript: [], running: false }),
    "session.setMode": () => null,
    "session.stop": () => { status({ running: false }); return null; },
    "session.reply": ({ reply }) => { replies.push(reply); return null; },
    "session.send": () => { status(); void options.turn({ emit, status, replies }).then(() => status({ running: false })); return null; },
  };
  const api = {
    call: async (method: string, params: unknown) => { calls.push([method, params]); return answers[method]!(params); },
    on: (fn: typeof listener) => { listener = fn; },
    closed: new Promise<void>(() => {}), close: () => {},
  } as unknown as Api;
  return { api, calls, replies };
}
const COMMAND = { id: "r1", sessionId: "s", kind: "command", command: "npm test", reason: "" };
const until = async (check: () => boolean) => { while (!check()) await new Promise((done) => setTimeout(done, 2)); };
function screenWith(answers: string[] | null) {
  const out: string[] = [];
  const told: string[] = [];
  const screen: Screen = { say: (text) => void out.push(text), tell: (line) => void told.push(line), ask: answers && (async (prompt) => { told.push(prompt); return answers.shift() ?? "n"; }) };
  return { screen, out, told };
}
const ARGS = { task: "go", folder: "/p", mode: "ask", resume: false } as const;

test("a file as input is never replaced by the keyboard", () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "khula-test-")), "input");
  writeFileSync(file, "y\n");
  for (const [name, expected] of [[file, true], [devNull, false]] as const) {
    const fd = openSync(name, "r");
    expect(isRedirected(fd)).toBe(expected);
    closeSync(fd);
  }
});

describe("a run", () => {
  const asks = async (core: Parameters<Parameters<typeof fake>[0]["turn"]>[0]) => {
    core.status({ pending: [COMMAND] });
    core.status({ pending: [COMMAND] }); // Sent again with every change; asked once.
    await until(() => core.replies.length > 0);
    core.status();
    core.emit("session.delta", { itemId: "a", text: "Hel" } satisfies Omit<Events["session.delta"], "sessionId">);
    core.emit("session.delta", { itemId: "a", text: "lo" });
    core.emit("session.item", { item: { type: "assistant", id: "a", text: "Hello", at: "" } });
  };

  test("the person answers, and the agent's words go to the output once", async () => {
    const { api, replies, calls } = fake({ trusted: true, turn: asks });
    const { screen, out } = screenWith(["y"]);
    expect(await runTask(api, ARGS, screen, new AbortController().signal)).toBe(0);
    expect(replies).toEqual([{ decision: "allow" }]);
    expect(out.join("")).toBe("Hello\n");
    expect(calls.some(([method]) => method === "project.trust")).toBe(false);
  });

  test("without a terminal everything is denied, trust is not given, and the exit code says so", async () => {
    const { api, replies, calls } = fake({ trusted: false, turn: asks });
    const { screen } = screenWith(null);
    expect(await runTask(api, ARGS, screen, new AbortController().signal)).toBe(3);
    expect(replies).toMatchObject([{ decision: "deny" }]);
    expect(calls.some(([method]) => method === "project.trust")).toBe(false);
  });

  test("trust needs a clear yes", async () => {
    for (const [answer, trusted] of [["", false], ["sure", false], ["a", false], ["y", true]] as const) {
      const { api, calls } = fake({ trusted: false, turn: async () => {} });
      await runTask(api, ARGS, screenWith([answer]).screen, new AbortController().signal);
      expect(calls.some(([method]) => method === "project.trust")).toBe(trusted);
    }
  });

  test("an error at the end fails the run, and Ctrl+C ends the turn", async () => {
    const failing = fake({ trusted: true, turn: async (core) => core.emit("session.item", { item: { type: "notice", id: "n", level: "error", text: "No \u001bkey", at: "" } }) });
    const { screen, told } = screenWith([]);
    expect(await runTask(failing.api, ARGS, screen, new AbortController().signal)).toBe(1);
    expect(told).toContain("No \u2039U+001B ESC\u203akey");
    const stop = new AbortController();
    const endless = fake({ trusted: true, turn: () => new Promise(() => {}) });
    setTimeout(() => stop.abort(), 20);
    expect(await runTask(endless.api, ARGS, screen, stop.signal)).toBe(1);
    expect(endless.calls.at(-1)?.[0]).toBe("session.stop");
  });
});
