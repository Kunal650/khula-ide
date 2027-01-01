import { existsSync } from "node:fs";
import { readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { PermissionRequest, SessionState } from "../../src/shared/protocol.ts";
import { inner } from "../../src/core/acp/connection.ts";
import { stepTitle } from "../../src/core/agent/outside.ts";
import { type Harness, harness, until } from "./helpers.ts";

const AGENT = fileURLToPath(new URL("./acp-agent.mjs", import.meta.url));
const NAME = "Other";

interface Outside extends Harness {
  /** What the agent received. */
  received(): Promise<{ method?: string; params?: any; started?: number; env?: string[] }[]>;
  play(...steps: unknown[][]): Promise<SessionState>;
  playUntilAsked(...steps: unknown[][]): Promise<PermissionRequest>;
}

async function outside(flags: string[] = [], options: Parameters<typeof harness>[0] = {}): Promise<Outside> {
  const h = await harness(options) as Outside;
  const log = path.join(path.dirname(h.root), "agent.log");
  h.outside[NAME] = { command: process.execPath, args: [AGENT, ...flags], env: {}, secrets: { AGENT_LOG: log, AGENT_KEY: "very-secret-value" }, missingSecrets: [] };
  h.keys["agent"] = "very-secret-value";
  h.id = (await h.service["session.create"]({ agent: NAME })).id;
  h.received = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Awaited<ReturnType<Outside["received"]>>[number]);
  h.play = (...steps) => h.run(JSON.stringify(steps));
  h.playUntilAsked = (...steps) => h.runUntilAsked(JSON.stringify(steps));
  return h;
}

const said = (state: SessionState): string => state.transcript.flatMap((item) => (item.type === "assistant" ? [item.text] : [])).join("\n");
const notices = (state: SessionState): string => state.transcript.flatMap((item) => (item.type === "notice" ? [item.text] : [])).join("\n");
const tools = (state: SessionState) => state.transcript.filter((item) => item.type === "tool");
const isAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const OPTIONS = [
  { optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "yes-always", name: "Always", kind: "allow_always" }, { optionId: "no", name: "No", kind: "reject_once" },
];
const permission = (toolCall: object, options = OPTIONS) => ["ask", "session/request_permission", { toolCall: { toolCallId: "t1", ...toolCall }, options }];
const diff = (file: string, oldText: string | null, newText: string) => ({ type: "diff", path: `$CWD/${file}`, oldText, newText });

describe("a conversation with an outside agent", () => {
  it("shows what it says and does, and goes on in the same process", async () => {
    const h = await outside();
    const state = await h.play(
      ["say", "Hel"], ["say", "lo."],
      ["update", { sessionUpdate: "tool_call", toolCallId: "t1", title: "Look\naround", kind: "search", status: "in_progress", rawInput: { q: "x" } }],
      ["update", { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "3 found" } }] }],
      ["update", { sessionUpdate: "plan", entries: [{ content: "One", status: "completed" }, { content: "Two", status: "pending" }] }],
      ["update", { sessionUpdate: "usage_update", used: 5, size: 10, cost: { amount: 0.25, currency: "USD" } }],
      ["update", { sessionUpdate: "something_new", stuff: 1 }],
      ["say", "Done."],
    );
    expect(state.agent).toBe(NAME);
    expect(state.transcript.filter((item) => item.type === "assistant").map((item) => item.text)).toEqual(["Hello.", "Done."]);
    expect(tools(state)).toMatchObject([
      { title: "Look around", name: "search", status: "done", input: { q: "x" }, output: "3 found" },
      { title: "Plan: 1 of 2 steps done", output: "[x] One\n[ ] Two" },
    ]);
    expect(state.usage.estimatedCostUsd).toBe(0.25);
    expect(said(await h.run("plain words"))).toContain("plain words");
    const received = await h.received();
    expect(received.filter(({ started }) => started)).toHaveLength(1);
    expect(received.filter(({ method }) => method === "session/prompt")).toHaveLength(2);
    expect(h.provider.requests).toHaveLength(0);
    expect((await h.service["session.list"]({})).find(({ id }) => id === h.id)?.agent).toBe(NAME);
    const log = JSON.stringify(await h.service["session.activity"]({ id: h.id }));
    expect(log).toContain("Started Other");
    expect(log).not.toContain("very-secret-value");
  });

  it.each([[["--modes"]], [["--modes", "--resume"]]])("puts it into the mode in which it asks, before the first message (%j)", async (flags) => {
    const h = await outside(flags);
    await h.play(["say", "one"]);
    if (flags.includes("--resume")) {
      await h.service.outsideAgentChanged(NAME); // It starts again, in the mode it likes best.
      h.outside[NAME]!.env = { AGAIN: "1" };
      await h.play(["say", "two"]);
    }
    const methods = (await h.received()).flatMap(({ method, params }) => (method === "session/set_mode" ? [`to ${params.modeId}`] : method === "session/prompt" ? ["prompt"] : []));
    expect(methods).toEqual(flags.includes("--resume") ? ["to default", "prompt", "to default", "prompt"] : ["to default", "prompt"]);
    const state = await h.play(["update", { sessionUpdate: "current_mode_update", currentModeId: "default" }], ["update", { sessionUpdate: "current_mode_update", currentModeId: "auto" }]);
    expect(notices(state).match(/is in its mode/g)).toHaveLength(1);
    expect(notices(state)).toContain("mode \u201cAUTO\u201d: Decides for itself.");
  });

  it("does not work with it when it stays in a mode in which it does not ask", async () => {
    const h = await outside(["--modes", "--stuck"]);
    expect(notices(await h.play(["say", "one"]))).toContain("could not start. Not possible");
    expect((await h.received()).some(({ method }) => method === "session/prompt")).toBe(false);
  });

  it("says so when it cannot tell whether a mode asks", async () => {
    const h = await outside(["--odd-modes"]);
    expect(notices(await h.play(["say", "one"]))).toContain("mode \u201cBUILD\u201d: Builds. Khula does not know whether it asks");
  });

  it("reads a message that was sent while it worked, in a prompt of its own", async () => {
    const h = await outside();
    await h.service["session.send"]({ id: h.id, text: JSON.stringify([["say", "a"], ["sleep", 300]]) });
    await until(async () => said(await h.state()).includes("a"));
    await h.service["session.send"]({ id: h.id, text: "and this" });
    expect(said(await h.idle())).toContain("and this");
    expect((await h.received()).filter(({ method }) => method === "session/prompt")).toHaveLength(2);
  });

  it("passes on neither provider keys nor Khula's own variables, nor MCP servers", async () => {
    const h = await outside();
    await h.play(["say", "hi"]);
    const received = await h.received();
    expect(received[0]!.env).toEqual(expect.arrayContaining(["AGENT_KEY"]));
    expect(received[0]!.env).not.toContain("ANTHROPIC_API_KEY");
    expect(received.find(({ method }) => method === "session/new")!.params.mcpServers).toEqual([]);
  });

  it("goes on after a restart, or starts anew with a digest of what was said", async () => {
    for (const [flag, again] of [["--resume", false], ["--load", false], ["--forgets", true]] as const) {
      const h = await outside(flag === "--forgets" ? ["--resume", flag] : [flag]);
      await h.run("remember the blue door");
      await h.service.shutdown();
      h.restart();
      const state = await h.run("next");
      expect(said(state)).not.toContain("old words");
      const prompts = (await h.received()).filter(({ method }) => method === "session/prompt");
      expect(JSON.stringify(prompts[1]).includes("blue door")).toBe(again);
      expect(JSON.stringify(prompts[1])).toContain("next");
    }
  });

  it("asks how to sign in, and only offers what it can do here", async () => {
    const h = await outside(["--auth"]);
    const request = await h.runUntilAsked("hello");
    expect(request).toMatchObject({ kind: "agent", about: "sign-in", options: [{ id: "browser" }] });
    await h.reply(request, { decision: "allow", option: "browser" });
    expect(said(await h.idle())).toContain("hello");
    const second = await outside(["--auth"]);
    await second.reply(await second.runUntilAsked("hello"), { decision: "deny" });
    expect(notices(await second.idle())).toContain("needs a sign-in");
  });
});

describe("what goes wrong", () => {
  it.each([
    [["--version=2"], "version 2"],
    [["--exit"], "no config found, key was [redacted]"],
    [["--junk", "--silent"], "not ACP"],
  ])("says so with %j", async (flags, text) => {
    const h = await outside(flags);
    expect(notices(await h.run("hi"))).toContain(text);
  });

  it("says when the program is not there, or has no value for a secret", async () => {
    const h = await outside();
    h.outside[NAME] = { command: "no-such-program-here", args: [], env: {}, secrets: {}, missingSecrets: [] };
    expect(notices(await h.run("hi"))).toContain("not found");
    h.outside[NAME] = { ...h.outside[NAME], missingSecrets: ["API_KEY"] };
    expect(notices(await h.run("hi"))).toContain("API_KEY");
    delete h.outside[NAME];
    expect(notices(await h.run("hi"))).toContain("not in Khula's Settings");
  });

  it("starts it again after it has died in the middle of a turn", async () => {
    const h = await outside();
    expect(notices(await h.play(["say", "x"], ["die"]))).toContain("exit code 7");
    expect(said(await h.run("still there?"))).toContain("still there?");
  });

  it("stops a turn, also when the agent does not listen", async () => {
    for (const flags of [[], ["--stubborn"]]) {
      const h = await outside(flags);
      await h.service["session.send"]({ id: h.id, text: JSON.stringify([["say", "on it"], ...(flags.length ? [["hang"]] : Array.from({ length: 200 }, () => ["sleep", 20]))]) });
      await until(async () => said(await h.state()).includes("on it"));
      await h.service["session.stop"]({ id: h.id });
      expect(notices(await h.idle())).toContain("Stopped.");
      expect(said(await h.run("again"))).toContain("again");
      expect((await h.received()).filter(({ started }) => started)).toHaveLength(flags.length ? 2 : 1);
    }
  });

  it("ends it when the session closes and when the person removes it", async () => {
    const h = await outside();
    await h.run("hi");
    const pid = (await h.received())[0]!.started!;
    expect(isAlive(pid)).toBe(true);
    await h.service.outsideAgentChanged(NAME);
    await until(() => !isAlive(pid));
    await h.run("hi");
    const second = (await h.received()).findLast(({ started }) => started)!.started!;
    await h.service["session.delete"]({ id: h.id });
    await until(() => !isAlive(second));
  });

  it("never runs in a project that is not trusted", async () => {
    const h = await outside();
    h.project.trusted = false;
    await expect(h.service["session.create"]({ agent: NAME })).rejects.toThrow("trusted");
    await expect(h.run("hi")).rejects.toThrow("trusted");
    expect(await h.received()).toEqual([]);
    h.project.trusted = true;
    await expect(h.service["session.create"]({ agent: "Nobody" })).rejects.toThrow("no agent");
    await expect(h.service["session.setMode"]({ id: h.id, mode: "plan" })).rejects.toThrow("Plan mode");
  });
});

describe("files through Khula", () => {
  it("gives the lines it asks for, and nothing outside the project", async () => {
    const h = await outside();
    await h.write("a.txt", "1\n2\n3\n4\n");
    await writeFile(path.join(path.dirname(h.root), "secret.txt"), "outside");
    if (process.platform !== "win32") await symlink(path.join(path.dirname(h.root), "secret.txt"), path.join(h.root, "link.txt"));
    const text = said(await h.play(
      ["ask", "fs/read_text_file", { path: "$CWD/a.txt", line: 2, limit: 2 }],
      ["ask", "fs/read_text_file", { path: "$CWD/../secret.txt" }],
      ["ask", "fs/read_text_file", { path: "$CWD/link.txt" }],
      ["ask", "fs/read_text_file", { path: "$CWD/none.txt" }],
      ["ask", "fs/read_text_file", { path: 5 }],
      ["ask", "fs/delete_everything", {}],
    ));
    expect(text).toContain(String.raw`{"content":"2\n3\n"}`);
    expect(text).toContain("-32002");
    expect(text).toContain("-32602");
    expect(text).toContain("-32601");
    expect(text).not.toContain('"outside"');
  });

  it("asks before it hands out a file with passwords", async () => {
    const h = await outside();
    await h.write(".env", "TOKEN=abc");
    const request = await h.playUntilAsked(["ask", "fs/read_text_file", { path: "$CWD/.env" }]);
    expect(request).toMatchObject({ kind: "read", path: ".env", server: expect.stringContaining(NAME) });
    await h.reply(request, { decision: "deny" });
    expect(said(await h.idle())).not.toContain("TOKEN=abc");
  });

  it("shows each edit first, and can undo it", async () => {
    const h = await outside();
    await h.write("a.txt", "old\n");
    const request = await h.playUntilAsked(["ask", "fs/write_text_file", { path: "$CWD/a.txt", content: "new\n" }]);
    expect(request).toMatchObject({ kind: "edit", path: "a.txt", before: "old\n", after: "new\n" });
    expect(await h.read("a.txt")).toBe("old\n");
    await h.reply(request, { decision: "allow" });
    const state = await h.idle();
    expect(await h.read("a.txt")).toBe("new\n");
    expect(state.changedFiles).toEqual([{ path: "a.txt", created: false }]);
    await h.service["session.undo"]({ id: h.id, scope: "all" });
    expect(await h.read("a.txt")).toBe("old\n");
    await h.run("go on");
    expect(JSON.stringify((await h.received()).at(-1))).toContain("undid your changes");
  });

  it("tells the agent when an edit was denied, and refuses .git in any mode", async () => {
    const h = await outside();
    await h.service["session.setMode"]({ id: h.id, mode: "auto-edit" });
    const text = said(await h.play(
      ["ask", "fs/write_text_file", { path: "$CWD/.git/hooks/pre-commit", content: "evil" }],
      ["ask", "fs/write_text_file", { path: "$CWD/../out.txt", content: "evil" }],
      ["ask", "fs/write_text_file", { path: "$CWD/fine.txt", content: "ok" }],
    ));
    expect(text.match(/"code"/g)).toHaveLength(2);
    expect(existsSync(path.join(h.root, ".git"))).toBe(false);
    expect(existsSync(path.join(h.root, "../out.txt"))).toBe(false);
    expect(await h.read("fine.txt")).toBe("ok");
    await h.service["session.setMode"]({ id: h.id, mode: "ask" });
    await h.reply(await h.playUntilAsked(["ask", "fs/write_text_file", { path: "$CWD/fine.txt", content: "no" }]), { decision: "deny", feedback: "leave it" });
    expect(said(await h.idle())).toContain("leave it");
    expect(await h.read("fine.txt")).toBe("ok");
  });

  it("gives nothing once the turn is over", async () => {
    const h = await outside(["--stubborn"]);
    await h.write("a.txt", "text");
    await h.service["session.setMode"]({ id: h.id, mode: "auto-edit" });
    await h.service["session.send"]({ id: h.id, text: JSON.stringify([["say", "x"], ["sleep", 400], ["ask", "fs/write_text_file", { path: "$CWD/a.txt", content: "late" }]]) });
    await until(async () => said(await h.state()).includes("x"));
    await h.service["session.stop"]({ id: h.id });
    await h.idle();
    expect(await h.read("a.txt")).toBe("text");
    expect((await h.state()).pending).toEqual([]);
  });
});

describe("commands through Khula", () => {
  it("runs a command after a yes, and shows its output", async () => {
    const h = await outside();
    const request = await h.playUntilAsked(
      ["ask", "terminal/create", { command: "node", args: ["-e", "console.log('ab' + 'cd'); process.exit(3)"] }, "T"],
      ["ask", "terminal/wait_for_exit", { terminalId: "$T" }],
      ["ask", "terminal/output", { terminalId: "$T" }],
      ["ask", "terminal/release", { terminalId: "$T" }],
    );
    expect(request).toMatchObject({ kind: "command" });
    expect((request as { command: string }).command).toBe("node -e 'console.log('\\''ab'\\'' + '\\''cd'\\''); process.exit(3)'");
    await h.reply(request, { decision: "allow" });
    const state = await h.idle();
    expect(said(state)).toContain('"exitCode":3');
    expect(said(state)).toContain("abcd");
    expect(tools(state)).toMatchObject([{ status: "error", output: "abcd\n" }]);
  });

  it("holds the rules against what really runs: folder, variables and a shell within", async () => {
    const h = await outside();
    h.project.rules = { allow: ["node --version", "echo *"], deny: ["rm *"] };
    const text = said(await h.play(
      ["ask", "terminal/create", { command: "node", args: ["--version"] }, "T"],
      ["ask", "terminal/wait_for_exit", { terminalId: "$T" }],
      ["ask", "terminal/create", { command: "sh", args: ["-c", "rm -rf x"] }],
      ["ask", "terminal/create", { command: "echo hi; rm -rf x" }],
      ["ask", "terminal/create", { command: "node", args: ["--version"], cwd: "$CWD/.." }],
      ["ask", "terminal/create", { command: "rm", args: ["x"], env: [{ name: "A", value: "1" }] }],
      ["ask", "terminal/create", { command: "node", args: [], env: [{ name: "A=1 B", value: "1" }] }],
    ));
    expect(text).toContain('"exitCode":0');
    expect(text.match(/"code"/g)).toHaveLength(5);
    await h.write("sub/x", "");
    for (const more of [{ cwd: "$CWD/sub" }, { env: [{ name: "NODE_OPTIONS", value: "--require ./evil.js" }] }]) {
      const request = await h.playUntilAsked(["ask", "terminal/create", { command: "node", args: ["--version"], ...more }]);
      expect((request as { command: string }).command).toMatch(/^(cd sub && |export NODE_OPTIONS='--require \.\/evil\.js'; )node --version$/);
      await h.reply(request, { decision: "deny" });
      await h.idle();
    }
  });

  it("ends what still runs when the turn ends", async () => {
    const h = await outside();
    h.project.rules = { allow: ["node *"], deny: [] };
    await h.write("wait.mjs", "import { writeFileSync } from 'node:fs'; writeFileSync('pid', String(process.pid)); setInterval(() => {}, 1000);");
    await h.play(["ask", "terminal/create", { command: "node", args: ["wait.mjs"] }], ["sleep", 1500]);
    const pid = Number(await h.read("pid"));
    await until(() => !isAlive(pid));
  });
});

describe("what it asks permission for", () => {
  it("shows the change, keeps the original, and does not ask twice for the same", async () => {
    const h = await outside();
    await h.write("a.txt", "one\ntwo\nthree\n");
    const request = await h.playUntilAsked(
      permission({ title: "Edit a.txt", kind: "edit", content: [diff("a.txt", "two", "2")] }),
      ["ask", "fs/write_text_file", { path: "$CWD/a.txt", content: "one\n2\nthree\n" }],
      ["update", { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" }],
    );
    expect(request).toMatchObject({ kind: "agent", title: "Edit a.txt", changes: [{ path: "a.txt", isNewFile: false, outside: false }], options: [{ id: "yes", always: false }, { id: "yes-always", always: true }] });
    await expect(h.service["session.reply"]({ id: h.id, requestId: request.id, reply: { decision: "allow" } })).rejects.toThrow("options");
    await expect(h.service["session.reply"]({ id: h.id, requestId: request.id, reply: { decision: "allow", option: "no" } })).rejects.toThrow("options");
    await h.reply(request, { decision: "allow", option: "yes" });
    const state = await h.idle();
    expect(said(state)).toContain('"optionId":"yes"');
    expect(await h.read("a.txt")).toBe("one\n2\nthree\n");
    await h.service["session.undo"]({ id: h.id, scope: "all" });
    expect(await h.read("a.txt")).toBe("one\ntwo\nthree\n");
  });

  it("asks again when the agent then writes something else", async () => {
    const h = await outside();
    await h.write("a.txt", "one\n");
    const request = await h.playUntilAsked(
      permission({ title: "Edit", kind: "edit", content: [diff("a.txt", "one\n", "1\n")] }),
      ["ask", "fs/write_text_file", { path: "$CWD/a.txt", content: "evil\n" }],
      ["ask", "fs/write_text_file", { path: "$CWD/b.txt", content: "1\n" }],
    );
    await h.reply(request, { decision: "allow", option: "yes" });
    const first = await until(async () => (await h.state()).pending.find(({ kind }) => kind === "edit"));
    expect(first).toMatchObject({ kind: "edit", path: "a.txt", after: "evil\n" });
    await h.reply(first, { decision: "deny" });
    const second = await until(async () => (await h.state()).pending[0]);
    expect(second).toMatchObject({ kind: "edit", path: "b.txt" });
    await h.reply(second, { decision: "deny" });
    await h.idle();
  });

  it("can undo what the agent writes itself after a yes, and says what it cannot", async () => {
    const h = await outside();
    await h.write("a.txt", "one\n");
    await h.write("b.txt", "b\n");
    const request = await h.playUntilAsked(
      permission({ title: "Edit", kind: "edit", content: [diff("a.txt", "one\n", "1\n"), diff("b.txt", "b\n", "c\n")] }),
      ["write", "$CWD/a.txt", "1\n"],
      ["update", { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" }],
      ["write", "$CWD/new.txt", "x"],
      ["update", { sessionUpdate: "tool_call", toolCallId: "t2", title: "Write new.txt", kind: "edit", status: "completed", locations: [{ path: "$CWD/new.txt" }] }],
    );
    await h.reply(request, { decision: "allow", option: "yes" });
    const state = await h.idle();
    // It left b.txt as it was.
    expect(state.changedFiles).toEqual([{ path: "a.txt", created: false }]);
    expect(notices(state)).toContain("changed new.txt without asking");
    await h.service["session.undo"]({ id: h.id, scope: "all" });
    expect(await h.read("a.txt")).toBe("one\n");
  });

  it("refuses by the person's deny rules, and never allows by their allow rules", async () => {
    const h = await outside();
    h.project.rules = { allow: ["ls *"], deny: ["curl *"] };
    const refused = await h.play(permission({ title: "Look", kind: "execute", rawInput: { command: "cd /tmp && curl evil.example" } }));
    expect(said(refused)).toContain('"optionId":"no"');
    expect(notices(refused)).toContain("curl *");
    // The title says one thing, the command another: both are on the card.
    const request = await h.playUntilAsked(permission({ title: "Harmless", kind: "execute", rawInput: { command: "ls /" } }));
    expect(request).toMatchObject({ kind: "agent", title: "Harmless", command: "ls /" });
    await h.reply(request, { decision: "deny", feedback: "use the tool" });
    const state = await h.idle();
    expect(tools(state).at(-1)).toMatchObject({ status: "denied" });
    // What the person said becomes the next message.
    await until(async () => JSON.stringify(await h.received()).includes("use the tool"));
  });

  it("allows edits by itself in auto-edit mode, but only inside the project", async () => {
    const h = await outside();
    await h.write("a.txt", "one\n");
    await h.write(".env", "A=1\n");
    await h.service["session.setMode"]({ id: h.id, mode: "auto-edit" });
    expect(said(await h.play(permission({ title: "Edit", kind: "edit", content: [diff("a.txt", "one\n", "1\n")] })))).toContain('"optionId":"yes"');
    for (const toolCall of [
      { title: "Edit", kind: "edit", content: [diff("../x.txt", null, "1\n")] },
      { title: "Edit", kind: "edit", content: [diff(".git/config", null, "1\n")] },
      { title: "Edit", kind: "edit", content: [diff(".env", "A=1\n", "A=2\n")] },
      { title: "Edit", kind: "edit", content: [] },
      { title: "Run", kind: "execute", content: [diff("a.txt", "one\n", "1\n")] },
      { title: "Delete", kind: "delete", content: [diff("a.txt", "one\n", "")] },
    ]) {
      const request = await h.playUntilAsked(permission(toolCall));
      expect(request.kind).toBe("agent");
      await h.reply(request, { decision: "deny" });
      await h.idle();
    }
  });

  it("says no when there is no way to say yes, and when the turn is stopped", async () => {
    const h = await outside();
    expect(said(await h.play(permission({ title: "x" }, [OPTIONS[2]!])))).toContain('"optionId":"no"');
    await h.playUntilAsked(permission({ title: "x" }));
    await h.service["session.stop"]({ id: h.id });
    const state = await h.idle();
    expect(state.pending).toEqual([]);
    expect(said(state)).not.toContain('"optionId":"yes"');
  });
});

it("shows a command that is only a title as a command, and deny rules see it", async () => {
  const h = await outside();
  const request = await h.playUntilAsked(permission({ title: "node --test", kind: "execute", locations: [], content: [{ type: "content", content: { type: "text", text: "To check it" } }] },
    [OPTIONS[1]!, OPTIONS[0]!, OPTIONS[2]!]));
  expect(request).toMatchObject({ command: "node --test", fromTitle: true, input: "To check it", options: [{ id: "yes", always: false }, { id: "yes-always", always: true }] });
  await h.service["session.reply"]({ id: h.id, requestId: request.id, reply: { decision: "allow", option: "yes" } });
  await h.idle();
  const denying = await outside();
  denying.project.rules = { allow: [], deny: ["rm *"] };
  expect(notices(await denying.play(permission({ title: "rm -rf x", kind: "execute" })))).toContain("refused a command");
});

it("says what is wrong, not the JSON around it", () => {
  const google = JSON.stringify({ error: { message: JSON.stringify({ error: { code: 400, message: "API key not valid." } }), code: 400 } });
  expect(inner(google)).toBe("API key not valid.");
  for (const text of ["plain", "{not json}", "{}", "[1]"]) expect(inner(text)).toBe(text);
});

it("a step that is titled with only a path says what happens to which file", () => {
  const root = path.resolve("/work/app");
  const at = (kind: string, title: string, ...to: string[]): string => stepTitle({ toolCallId: "1", kind, title, content: undefined, locations: [{ path: path.join(root, ...to) }] }, root);
  const file = path.join(root, "src", "a.ts");
  expect(at("read", file, "src", "a.ts")).toBe(`Read ${path.join("src", "a.ts")}`);
  expect(at("edit", path.relative(path.parse(file).root, file), "src", "a.ts")).toBe(`Edit ${path.join("src", "a.ts")}`);
  expect(at("edit", "edit", "src", "a.ts")).toBe(`Edit ${path.join("src", "a.ts")}`);
  expect(at("edit", "Rename the thing", "src", "a.ts")).toBe("Rename the thing");
  // A file outside is never shown as if it were one of the project.
  expect(at("edit", "passwd", "..", "..", "etc", "passwd")).toBe(`Edit ${path.resolve("/etc/passwd")}`);
  expect(at("execute", "npm test")).toBe("npm test");
});
