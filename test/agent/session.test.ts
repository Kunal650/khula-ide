import { existsSync } from "node:fs";
import { appendFile, cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import type { SessionData } from "../../src/core/agent/store.ts";
import type { Message } from "../../src/core/providers/types.ts";
import { ProviderError } from "../../src/core/providers/types.ts";
import type { SessionState, TranscriptItem } from "../../src/shared/protocol.ts";
import { call, calls, type Harness, harness, until } from "./helpers.ts";

const write = (path: string, content: string) => call("write_file", { path, content });
const read = (path: string) => call("read_file", { path });
const auto = (h: Harness) => h.service["session.setMode"]({ id: h.id, mode: "auto-edit" });
const undo = (h: Harness, scope: "last" | "all" = "all") => h.service["session.undo"]({ id: h.id, scope });
const sessionPath = async (h: Harness) => {
  const base = path.join(h.dataDir, "sessions");
  return path.join(base, (await readdir(base))[0]!, h.id);
};
const saved = async (h: Harness) =>
  JSON.parse(await readFile(path.join(await sessionPath(h), "session.json"), "utf8")) as SessionData;
const texts = (m: Message | undefined) =>
  m?.role === "user" ? m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n") : "";
const usage = (inputTokens: number) => ({ inputTokens, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 });

/** Rebuilds the state from events alone, as the window does. */
function replay(h: Harness): Partial<SessionState> & { transcript: TranscriptItem[] } {
  const transcript: TranscriptItem[] = [];
  let status = {};
  for (const { event, data } of h.events) {
    if (event === "session.status") status = data;
    if (event === "session.delta") {
      const item = transcript.find((i) => i.id === data.itemId);
      if (item?.type === "assistant") item.text += data.text;
      else transcript.push({ type: "assistant", id: data.itemId, text: data.text, at: "" });
    }
    if (event === "session.item") {
      const at = transcript.findIndex((i) => i.id === data.item.id);
      if (at < 0) transcript.push(data.item);
      else transcript[at] = data.item;
    }
  }
  return { ...status, transcript };
}

describe("a turn", () => {
  test("an empty answer is asked for once more, and then said", async () => {
    const h = await harness();
    h.provider.steps.push(calls(read("missing")), { text: "" }, { text: "I looked, but there is no such file." });
    const state = await h.run();
    expect(state.transcript.at(-1)).toMatchObject({ type: "assistant", text: "I looked, but there is no such file." });
    expect(texts(h.provider.last.messages.at(-1))).toContain("Your answer was empty");
    const before = h.provider.requests.length;
    h.provider.steps.push({ text: "" }, { text: "" });
    expect((await h.run()).transcript.at(-1)).toMatchObject({ type: "notice", text: "The model gave an empty answer." });
    expect(h.provider.requests.length).toBe(before + 2);
  });

  test("events alone rebuild the final state", async () => {
    const h = await harness();
    await auto(h);
    h.provider.steps.push({ ...calls(write("a.txt", "a"), read("a.txt")), text: "I will write a file." }, { text: "Done." });
    const state = await h.run("Make a file\nplease");
    expect(state.title).toBe("Make a file");
    expect(state.transcript.map((i) => i.type)).toEqual(["user", "assistant", "tool", "tool", "assistant"]);
    expect(state.usage).toEqual({ inputTokens: 200, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedCostUsd: 0.02 });
    const { sessionId: _, ...seen } = replay(h) as Record<string, unknown>;
    expect({ ...seen, id: h.id }).toEqual(state);
  });

  test("parallel calls are answered in one message, in order", async () => {
    const h = await harness();
    const wanted = [read("missing"), call("list_dir", {}), call("find_files", { query: "zz" })];
    h.provider.steps.push(calls(...wanted));
    await h.run();
    const [user, assistant, results, ...rest] = h.provider.last.messages;
    expect([user?.role, assistant?.role, results?.role, rest.length]).toEqual(["user", "assistant", "user", 0]);
    expect(h.provider.results.map((r) => r.callId)).toEqual(wanted.map((c) => c.id));
  });

  test("read_file numbers lines, honours the range and is capped", async () => {
    const h = await harness();
    await h.write("a.txt", "one\ntwo\nthree\n");
    await h.write("big.txt", "some text\n".repeat(20_000));
    h.provider.steps.push(calls(call("read_file", { path: "a.txt", start_line: 2, end_line: 2 }), read("big.txt"), call("read_file", { path: "a.txt", start_line: 9 })));
    await h.run();
    const [range, big, beyond] = h.provider.results;
    expect(range!.output).toBe("2\ttwo\n[Lines 2 to 2 of 3.]");
    expect(big!.output.length).toBeLessThan(61_000);
    expect(big!.output).toMatch(/Read on with start_line \d+/);
    expect(beyond!.isError).toBe(true);
  });

  test("a message sent during the work is read with the next step", async () => {
    const h = await harness();
    h.provider.steps.push(calls(write("a.txt", "a")));
    const request = await h.runUntilAsked("first");
    await h.service["session.send"]({ id: h.id, text: "and be brief" });
    expect((await h.state()).transcript.at(-1)).toMatchObject({ type: "user", text: "and be brief", waiting: true });
    expect(h.provider.requests).toHaveLength(1);
    await h.reply(request, { decision: "deny" });
    const state = await h.idle();
    expect(h.provider.requests).toHaveLength(2);
    const last = h.provider.last.messages.at(-1)!;
    expect(last.role === "user" && last.parts[0]).toMatchObject({ type: "tool-result" });
    expect(texts(last)).toContain("and be brief");
    expect(state.transcript.filter((i) => i.type === "user")).toMatchObject([{ text: "first" }, { text: "and be brief" }]);
    expect(JSON.stringify(state)).not.toContain("waiting");
    const { sessionId: _, ...seen } = replay(h) as Record<string, unknown>;
    expect({ ...seen, id: h.id }).toEqual(state);
  });

  test("one sent during the last answer is answered in the same turn", async () => {
    const h = await harness();
    h.provider.steps.push(async () => {
      await h.service["session.send"]({ id: h.id, text: "one more" });
      return { text: "Done." };
    });
    await h.run();
    expect(h.provider.requests).toHaveLength(2);
    expect(texts(h.provider.last.messages.at(-1))).toContain("one more");
  });

  test("one that was not read before a stop goes along with the next, also after a restart", async () => {
    const h = await harness();
    h.provider.steps.push(calls(write("a.txt", "a")));
    await h.runUntilAsked();
    await h.service["session.send"]({ id: h.id, text: "early" });
    await h.service["session.stop"]({ id: h.id });
    const state = await h.idle();
    expect(state.transcript.at(-1)).toMatchObject({ type: "notice", text: expect.stringContaining("not read your last message") });
    expect(h.provider.requests).toHaveLength(1);
    h.restart();
    await h.run("late");
    expect(texts(h.provider.last.messages.at(-1))).toMatch(/early[^]*late$/);
    expect(JSON.stringify(await h.state())).not.toContain("waiting");
  });

  test("messages sent as a turn ends are never lost", async () => {
    const h = await harness();
    for (let i = 0; i < 20; i++) {
      await h.service["session.send"]({ id: h.id, text: `first ${i}` });
      await until(() => h.provider.requests.length > 0);
      for (let n = 0; n < i % 5; n++) await new Promise((r) => setTimeout(r, 1));
      await h.service["session.send"]({ id: h.id, text: `second ${i}` });
      await h.idle();
      expect(texts(h.provider.last.messages.at(-1))).toContain(`second ${i}`);
    }
  });

  test("undo and empty messages are refused while running", async () => {
    const h = await harness();
    h.provider.steps.push(calls(write("a.txt", "a")));
    await h.runUntilAsked();
    await expect(undo(h)).rejects.toMatchObject({ code: "busy" });
    await expect(h.service["session.send"]({ id: h.id, text: " " })).rejects.toMatchObject({ code: "bad-request" });
  });

  test("stops at the cap on model requests", async () => {
    const h = await harness({ maxModelCalls: 3 });
    for (let i = 0; i < 9; i++) h.provider.steps.push(calls(call("list_dir", {})));
    const state = await h.run();
    expect(h.provider.requests).toHaveLength(3);
    expect(state.transcript.at(-1)).toMatchObject({ type: "notice", text: expect.stringContaining("3 model requests") });
  });

  test("a refusal runs no tools and is not sent back", async () => {
    const h = await harness();
    await auto(h);
    h.provider.steps.push({ ...calls(write("a.txt", "a")), stopReason: "refusal", stopDetail: "cyber" });
    const state = await h.run();
    expect(state.transcript.at(-1)).toMatchObject({ type: "notice", level: "error", text: expect.stringContaining("cyber") });
    expect(existsSync(path.join(h.root, "a.txt"))).toBe(false);
    await h.run("again");
    expect(h.provider.last.messages.every((m) => m.role === "user")).toBe(true);
  });

  test("calls cut off by the length limit are not run", async () => {
    const h = await harness();
    await auto(h);
    h.provider.steps.push({ ...calls(write("a.txt", "half")), stopReason: "max-tokens" });
    await h.run();
    expect(h.provider.results[0]).toMatchObject({ isError: true });
    expect(existsSync(path.join(h.root, "a.txt"))).toBe(false);
  });

  test("a paused answer is continued without a new user message", async () => {
    const h = await harness();
    h.provider.steps.push({ text: "Wait", stopReason: "pause" });
    await h.run();
    expect(h.provider.last.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  test("a broken stream is retried in place, with a limit", async () => {
    const h = await harness();
    const broken = () => { throw new ProviderError("retry", "cut off"); };
    h.provider.steps.push((r) => { r.onText("Half"); return broken(); }, { text: "Whole" });
    const state = await h.run();
    expect(state.transcript.map((i) => (i.type === "assistant" ? i.text : i.type))).toEqual(["user", "Whole"]);
    expect(replay(h).transcript).toEqual(state.transcript);
    h.provider.steps.push(broken, broken, broken, { text: "never" });
    expect((await h.run()).transcript.at(-1)).toMatchObject({ type: "notice", level: "error", text: "cut off" });
    expect(h.provider.steps).toHaveLength(1);
  });

  test("unreadable calls are explained, and end the turn when they go on", async () => {
    const h = await harness();
    for (let i = 0; i < 9; i++) h.provider.steps.push(calls({ ...write("a", "b"), invalid: "{\"path\": \"a" }));
    const state = await h.run();
    expect(h.provider.results[0]!.output).toContain("INVALID_JSON");
    expect(h.provider.requests).toHaveLength(4);
    expect(state.transcript.at(-1)).toMatchObject({ type: "notice", level: "error" });
  });

  test("project instructions are used only when the project is trusted", async () => {
    for (const trusted of [true, false]) {
      const h = await harness({ trusted });
      await h.write("AGENTS.md", "Use tabs.");
      h.project.instructionsFile = "AGENTS.md";
      await h.run();
      expect(h.provider.last.system.includes("Use tabs.")).toBe(trusted);
    }
  });

  test("the system prompt and tools stay the same when the mode changes", async () => {
    const h = await harness();
    await h.run("one");
    await auto(h);
    await h.run("two");
    const [first, second] = h.provider.requests;
    expect(second!.system).toBe(first!.system);
    expect(second!.tools).toEqual(first!.tools);
    expect(texts(second!.messages.at(-1))).toContain("The mode is \"auto-edit\"");
    await h.run("three");
    expect(texts(h.provider.last.messages.at(-1))).toBe("three");
  });

  test("vendor content is replayed for the same model only", async () => {
    const h = await harness();
    const raw = [{ type: "thinking", signature: "s" }, { type: "text", text: "A" }];
    h.provider.steps.push({ text: "A", raw }, { text: "B", raw });
    await h.run();
    await h.run();
    expect(h.provider.last.messages[1]).toMatchObject({ raw });
    h.model = { ...h.model, model: "other" };
    await h.run();
    expect(h.provider.last.messages.some((m) => "raw" in m)).toBe(false);
    expect(h.provider.last.messages[1]).toMatchObject({ role: "assistant", text: "A" });
  });

  test("rejected vendor content is left out once, then the request is repeated", async () => {
    const h = await harness();
    h.provider.steps.push({ text: "A", raw: [{ type: "text", text: "A" }] }, () => { throw new ProviderError("bad-request", "thinking blocks"); }, { text: "B" });
    await h.run();
    expect((await h.run()).transcript.at(-1)).toMatchObject({ type: "assistant", text: "B" });
    expect(h.provider.last.messages.some((m) => "raw" in m)).toBe(false);
  });
});

describe("stop", () => {
  const stop = async (h: Harness) => {
    const start = Date.now();
    await h.service["session.stop"]({ id: h.id });
    expect(Date.now() - start).toBeLessThan(600);
    const state = await h.state();
    expect(state).toMatchObject({ running: false, pending: [] });
    expect(state.transcript.some((i) => i.type === "tool" && i.status === "running")).toBe(false);
    return state;
  };

  test("ends a stream that ignores the signal; the session stays usable", async () => {
    const h = await harness();
    h.provider.steps.push((r) => { r.onText("Half an ans"); return new Promise(() => {}); });
    await h.service["session.send"]({ id: h.id, text: "go" });
    await until(() => h.events.some((e) => e.event === "session.delta"));
    const state = await stop(h);
    expect(state.transcript.slice(-2)).toMatchObject([{ type: "assistant", text: "Half an ans" }, { type: "notice", text: "Stopped." }]);
    expect((await h.run("again")).transcript.at(-1)).toMatchObject({ text: "Done." });
    expect(h.provider.last.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(texts(h.provider.last.messages.at(-1))).toContain("stopped the previous turn");
  });

  test("denies what is waiting and answers every open call", async () => {
    const h = await harness();
    const wanted = [write("a.txt", "a"), write("b.txt", "b"), read("a.txt")];
    h.provider.steps.push(calls(...wanted));
    await h.runUntilAsked();
    await stop(h);
    expect(await readdir(h.root)).toEqual([]);
    await h.run("again");
    expect(h.provider.results.map((r) => r.callId)).toEqual(wanted.map((c) => c.id));
  });

  test("kills a command together with its children", { timeout: 40_000 }, async () => {
    const h = await harness();
    h.project.rules.allow.push("sh slow.sh");
    await h.write("slow.sh", "trap '' TERM\n(trap '' TERM; echo ready; sleep 1; touch late) &\nwait; sleep 30");
    h.provider.steps.push(calls(call("run_command", { command: "sh slow.sh", reason: "" })));
    await h.service["session.send"]({ id: h.id, text: "go" });
    await until(async () => (await h.state()).transcript.some((i) => i.type === "tool" && i.output.includes("ready")), 20_000); // The first shell on a busy Windows machine takes long.
    await stop(h);
    await new Promise((r) => setTimeout(r, 1100));
    expect(existsSync(path.join(h.root, "late"))).toBe(false);
  });

  test("does nothing when idle, and shutdown ends a running turn", async () => {
    const h = await harness();
    await h.service["session.stop"]({ id: h.id });
    h.provider.steps.push(calls(write("a.txt", "a")));
    await h.runUntilAsked();
    await h.service.shutdown();
    expect(await h.state()).toMatchObject({ running: false, pending: [] });
  });
});

describe("undo", () => {
  test("restores the first originals, deletes new files, tells the model", async () => {
    const h = await harness();
    await h.write("a.txt", "\ufefforiginal\r\n");
    await auto(h);
    h.provider.steps.push(calls(write("a.txt", "1"), write("a.txt", "2"), write("sub/new.txt", "n")));
    const state = await h.run();
    expect(state.changedFiles).toEqual([{ path: "a.txt", created: false }, { path: "sub/new.txt", created: true }]);
    h.restart();
    expect((await undo(h)).restored.sort()).toEqual(["a.txt", "sub/new.txt"]);
    expect(await h.read("a.txt")).toBe("\ufefforiginal\r\n");
    expect(existsSync(path.join(h.root, "sub/new.txt"))).toBe(false);
    expect((await h.state()).changedFiles).toEqual([]);
    expect(await undo(h)).toEqual({ restored: [] });
    await h.run("next");
    expect(texts(h.provider.last.messages.at(-1))).toMatch(/undid your changes.*a\.txt/);
  });

  test("keeps a copy of what the person wrote after the agent", async () => {
    const h = await harness();
    await h.write("a.txt", "original");
    await auto(h);
    h.provider.steps.push(calls(write("a.txt", "agent")));
    await h.run();
    await h.write("a.txt", "agent and mine");
    await undo(h);
    expect(await h.read("a.txt")).toBe("original");
    const backups = path.join(await sessionPath(h), "backups");
    const [stamp] = await readdir(backups);
    expect(await readFile(path.join(backups, stamp!, "a.txt"), "utf8")).toBe("agent and mine");
  });

  test("the last request alone can be undone, then the one before", async () => {
    const h = await harness();
    await h.write("a.txt", "0");
    await auto(h);
    h.provider.steps.push(calls(write("a.txt", "1")), { text: "ok" });
    expect((await h.run("one")).lastChange).toEqual({ request: "one", files: [{ path: "a.txt", created: false }], earlier: false });
    h.provider.steps.push(calls(write("a.txt", "2"), write("b.txt", "2")), { text: "ok" });
    await h.run("two");
    await h.write("a.txt", "2 and mine");
    h.provider.steps.push(calls(write("a.txt", "3"), write("a.txt", "3b"), write("c.txt", "3")), { text: "ok" });
    const third = await h.run("three");
    await h.run("only a question");
    expect(third.lastChange).toMatchObject({ request: "three", files: [{ path: "a.txt" }, { path: "c.txt", created: true }], earlier: true });
    expect(third.changedFiles.map((f) => f.path)).toEqual(["a.txt", "b.txt", "c.txt"]);
    h.restart();
    expect((await undo(h, "last")).restored.sort()).toEqual(["a.txt", "c.txt"]);
    expect(await h.read("a.txt")).toBe("2 and mine");
    expect(await h.read("b.txt")).toBe("2");
    expect(existsSync(path.join(h.root, "c.txt"))).toBe(false);
    expect((await h.state()).lastChange).toMatchObject({ request: "two" });
    await undo(h, "last");
    expect(await h.read("a.txt")).toBe("1");
    expect(existsSync(path.join(h.root, "b.txt"))).toBe(false);
    await undo(h, "last");
    expect(await h.read("a.txt")).toBe("0");
    expect(await undo(h, "last")).toEqual({ restored: [] });
  });

  test("undoing all goes back past every request and keeps the newest text as a copy", async () => {
    const h = await harness();
    await h.write("a.txt", "0");
    await auto(h);
    for (const text of ["1", "2"]) {
      h.provider.steps.push(calls(write("a.txt", text)), { text: "ok" });
      await h.run(text);
    }
    expect(await undo(h)).toEqual({ restored: ["a.txt"] });
    expect(await h.read("a.txt")).toBe("0");
    expect(await h.state()).toMatchObject({ changedFiles: [], lastChange: null });
    const backups = path.join(await sessionPath(h), "backups");
    const [stamp] = await readdir(backups);
    expect(await readFile(path.join(backups, stamp!, "a.txt"), "utf8")).toBe("2");
  });

  test("starts over after an undo", async () => {
    const h = await harness();
    await h.write("a.txt", "v1");
    await auto(h);
    h.provider.steps.push(calls(write("a.txt", "agent")));
    await h.run();
    await undo(h);
    await h.write("a.txt", "v2");
    h.provider.steps.push(calls(write("a.txt", "agent again")));
    await h.run();
    await undo(h);
    expect(await h.read("a.txt")).toBe("v2");
  });
});

describe("sessions on disk", () => {
  test("a crash in the middle of a turn loses nothing that was finished", async () => {
    const h = await harness();
    const wanted = [read("a.txt"), write("b.txt", "b"), write("c.txt", "c")];
    await h.write("a.txt", "content of a");
    h.provider.steps.push(calls(...wanted));
    await h.runUntilAsked();
    await until(async () => (await saved(h)).results.length === 1);
    // The folder as it was at this moment, opened by a new process.
    const dir = await sessionPath(h);
    const copy = `${dir.slice(0, -12)}aaaaaaaaaaaa`;
    await cp(dir, copy, { recursive: true });
    await h.service["session.stop"]({ id: h.id });
    await appendFile(path.join(copy, "activity.jsonl"), "{\"at\": \"half a li");
    h.id = path.basename(copy);
    const state = await h.state();
    expect(state).toMatchObject({ running: false, pending: [] });
    expect(state.transcript.filter((i) => i.type === "tool").map((i) => i.status)).toEqual(["done", "error"]);
    await h.run("go on");
    expect(h.provider.results.map((r) => r.callId)).toEqual(wanted.map((c) => c.id));
    expect(h.provider.results[0]!.output).toContain("content of a");
    expect(h.provider.results[2]!.output).toContain("Interrupted");
    const activity = await h.service["session.activity"]({ id: h.id });
    expect(activity.at(-1)).toMatchObject({ kind: "model-response" });
  });

  test("list is newest first and searches titles and text", async () => {
    const h = await harness();
    h.provider.steps.push({ text: "The answer is Zebra." });
    await h.run("First question");
    const first = h.id;
    h.id = (await h.service["session.create"]({})).id;
    await h.run("Second question");
    h.restart();
    const list = (query?: string) => h.service["session.list"](query === undefined ? {} : { query });
    expect((await list()).map((s) => s.title)).toEqual(["Second question", "First question"]);
    expect((await list("zebra answer")).map((s) => s.id)).toEqual([first]);
    expect((await list("SECOND")).map((s) => s.id)).toEqual([h.id]);
    await h.service["session.delete"]({ id: first });
    expect(await list()).toHaveLength(1);
    await expect(h.service["session.open"]({ id: first })).rejects.toMatchObject({ code: "not-found" });
    h.project.root = "/other";
    expect(await list()).toEqual([]);
  });

  test.each(["../x", "..", "", "a/b", "20260101000000-aaaaaaaaaaaa/../..", "20260101000000-AAAAAAAAAAAA", null, {}])(
    "the id %j is refused everywhere", async (id) => {
      const h = await harness();
      const bad = { id: id as string };
      await writeFile(path.join(h.dataDir, "keep"), "");
      for (const method of ["session.open", "session.delete", "session.stop", "session.activity"] as const) {
        await expect(h.service[method](bad)).rejects.toMatchObject({ code: "bad-request" });
      }
      expect(existsSync(path.join(h.dataDir, "keep"))).toBe(true);
    });

  test("a damaged session does not hide the others and can be deleted", async () => {
    const h = await harness();
    const dir = path.join(path.dirname(await sessionPath(h)), "20260101000000-aaaaaaaaaaaa");
    await mkdir(dir);
    await writeFile(path.join(dir, "session.json"), "{ not json");
    expect(await h.service["session.list"]({})).toHaveLength(1);
    await expect(h.service["session.open"]({ id: path.basename(dir) })).rejects.toMatchObject({ code: "failed" });
    await h.service["session.delete"]({ id: path.basename(dir) });
    expect(existsSync(dir)).toBe(false);
  });

  test("everything needs an open project", async () => {
    const h = await harness();
    const project = h.project;
    h.project = null as never;
    await expect(h.service["session.create"]({})).rejects.toMatchObject({ code: "no-project" });
    h.project = project;
  });
});

describe("compaction", () => {
  test("past the limit the model works from a summary and the transcript stays whole", async () => {
    const h = await harness();
    h.model.contextLimit = 1000;
    h.provider.steps.push(
      { ...calls(call("list_dir", {})), usage: { ...usage(600), cacheReadTokens: 500 } },
      { text: "SUMMARY" },
      { text: "Finished", usage: usage(50) },
    );
    const state = await h.run("The big request");
    expect(h.provider.requests).toHaveLength(3);
    expect(h.provider.requests[1]!.messages).toHaveLength(4);
    const fresh = h.provider.requests[2]!.messages;
    expect(fresh).toHaveLength(1);
    expect(texts(fresh[0])).toMatch(/SUMMARY[\s\S]*The big request[\s\S]*The mode is/);
    expect(state.transcript.map((i) => i.type)).toEqual(["user", "tool", "notice", "assistant"]);
    await h.run("more");
    expect(h.provider.last.messages).toHaveLength(3);
  });

  test("a limit below the fixed size of a request does not summarise for ever", async () => {
    const h = await harness();
    h.model.contextLimit = 10;
    const more = Array.from({ length: 6 }, () => calls(call("list_dir", {})));
    h.provider.steps.push(calls(call("list_dir", {})), { text: "S" }, ...more);
    const state = await h.run();
    expect(state.transcript.filter((i) => i.type === "notice")).toHaveLength(1);
  });

  test("an overflow error summarises extracts once and tries again", async () => {
    const h = await harness();
    const overflow = () => { throw new ProviderError("overflow", "prompt is too long"); };
    await h.write("a.txt", "z".repeat(1500));
    h.provider.steps.push(calls(read("a.txt")), overflow, overflow, { text: "SHORT" }, { text: "Finished" });
    const state = await h.run("Request");
    expect(state.transcript.at(-1)).toMatchObject({ type: "assistant", text: "Finished" });
    expect(h.provider.requests[3]!.messages).toHaveLength(1);
    expect(h.provider.requests[3]!.tools).toEqual([]);
    h.provider.steps.push(overflow, { text: "SHORT" }, overflow, { text: "never" });
    expect((await h.run("Request")).transcript.at(-1)).toMatchObject({ type: "notice", level: "error" });
  });

  test("without reported usage the size is estimated", async () => {
    const h = await harness();
    h.model.contextLimit = 5000;
    await h.write("a.txt", "word ".repeat(350).concat("\n").repeat(20));
    h.provider.steps.push({ ...calls(read("a.txt")), usage: null }, { ...calls(call("list_dir", {})), usage: null }, { text: "S", usage: null });
    const state = await h.run();
    expect(state.transcript.some((i) => i.type === "notice" && i.text.includes("summary"))).toBe(true);
  });
});

describe("activity log", () => {
  test("names what was sent where, each file once per destination", async () => {
    const h = await harness();
    await h.write("a.txt", "alpha");
    await h.write("b.txt", "beta");
    h.project.rules.allow.push("echo hi");
    h.provider.steps.push(calls(read("a.txt"), call("search_text", { query: "beta" }), call("run_command", { command: "echo hi", reason: "" })));
    await h.run();
    h.model = { ...h.model, baseUrl: "http://other", model: "other" };
    await h.run();
    const log = await h.service["session.activity"]({ id: h.id });
    const requests = log.filter((e) => e.kind === "model-request").map((e) => e.detail as Record<string, unknown>);
    expect(requests.map((r) => r.files)).toEqual([[], ["a.txt", "b.txt"], ["a.txt", "b.txt"]]);
    expect(requests.map((r) => r.commandOutputs)).toEqual([[], ["echo hi"], []]);
    expect(requests[1]).toMatchObject({ provider: "openai-compatible", model: "fake-model", baseUrl: "http://fake.test/v1", messages: 3 });
    expect(log.map((e) => e.kind)).toEqual([
      "model-request", "model-response", "tool", "tool", "permission", "tool", "model-request", "model-response", "model-request", "model-response",
    ]);
    expect(log.every((e) => e.sessionId === h.id && !Number.isNaN(Date.parse(e.at)))).toBe(true);
  });

  test("never holds a key", async () => {
    const h = await harness();
    const key = "local-key-\"quoted\"-12345";
    h.keys["openai-compatible"] = key;
    h.provider.steps.push(calls(write("a.txt", `key=${key}`)), () => { throw new Error(`Bad key ${key} and sk-ant-REDACTED`); });
    await h.reply(await h.runUntilAsked(), { decision: "deny", feedback: `not ${key}` });
    const state = await h.idle();
    expect(state.transcript.at(-1)).toMatchObject({ type: "notice", text: "Bad key [redacted] and [redacted]" });
    await undo(h);
    const raw = await readFile(path.join(await sessionPath(h), "activity.jsonl"), "utf8");
    expect(raw).toContain("[redacted]");
    expect(raw).not.toMatch(/quoted|abcdefghijk/);
  });
});
