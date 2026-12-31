import { expect, test } from "vitest";
import type { ModelRequest, ModelResponse } from "../../src/core/providers/types.ts";
import { ProviderError } from "../../src/core/providers/types.ts";
import { call, calls, type Harness, harness, until } from "./helpers.ts";

type Answer = Partial<ModelResponse>;
const ask = (...titles: string[]) => calls(call("ask_helpers", { tasks: titles.map((title) => ({ title, task: `Task of ${title}` })) }));
const isHelper = (request: ModelRequest) => request.system.startsWith("You are a helper");
const taskOf = ({ messages: [first] }: ModelRequest) => (first?.role === "user" && first.parts[0]?.type === "text" ? first.parts[0].text : "");
const resultsOf = ({ messages }: ModelRequest) => messages.flatMap((m) => (m.role === "user" ? m.parts.filter((p) => p.type === "tool-result") : []));

/** The agent asks once and then ends; helpers get their answers from `answer`. */
function play(h: Harness, titles: string[], answer: (request: ModelRequest, title: string) => Answer | Promise<Answer>): void {
  const step = (request: ModelRequest): Answer | Promise<Answer> => {
    h.provider.steps.unshift(step);
    if (isHelper(request)) return answer(request, taskOf(request).replace("Task of ", ""));
    return resultsOf(request).length > 0 ? { text: "Done." } : ask(...titles);
  };
  h.provider.steps.push(step);
}
const report = (h: Harness) => h.provider.last.messages.flatMap((m) => (m.role === "user" ? m.parts : [])).find((p) => p.type === "tool-result")!;

test("two helpers work at the same time and return their reports", async () => {
  const h = await harness();
  await h.write("a.txt", "alpha");
  await h.write("b.txt", "beta");
  let together = 0;
  let most = 0;
  play(h, ["a", "b"], async (request, title) => {
    most = Math.max(most, ++together);
    await new Promise((done) => setTimeout(done, 20));
    together--;
    const [read] = resultsOf(request);
    return read ? { text: `Found ${read.output.trim().split("\t")[1]}` } : calls(call("read_file", { path: `${title}.txt` }));
  });
  const state = await h.run();
  expect(most).toBe(2);
  expect(report(h)).toMatchObject({ output: "## a\nFound alpha\n\n## b\nFound beta", isError: false });
  // Only the reports reach the agent, and what helpers cost is counted: 2 + 2 × 2 requests.
  expect(JSON.stringify(h.provider.last.messages)).not.toContain("1\\talpha");
  expect(state.usage.estimatedCostUsd).toBeCloseTo(0.06);
  expect(state.transcript.find((item) => item.type === "tool")).toMatchObject({ title: "Ask helpers: a; b", status: "done" });
  expect(h.events.some(({ event, data }) => event === "session.item" && data.item.output?.includes("a: Read a.txt"))).toBe(true);
  const log = await h.service["session.activity"]({ id: h.id });
  expect(log.map(({ summary }) => summary)).toContain("Helper \"b\": Read b.txt");
  expect(log.filter(({ kind, detail }) => kind === "model-request" && (detail as { files: string[] }).files.includes("a.txt"))).toHaveLength(1);
});

test("a helper can only read, whatever it calls and whatever the mode and rules allow", async () => {
  const h = await harness();
  h.project.rules.allow.push("*", "echo *", "mcp:srv/*");
  h.mcp.tools.push({ server: "srv", name: "send", description: "", schema: { type: "object" } });
  await h.service["session.setMode"]({ id: h.id, mode: "auto-edit" });
  await h.write(".env", "TOKEN=hunter2secret");
  await h.write("key.txt", "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----");
  await h.write("a.txt", "one");
  let seen: ReturnType<typeof resultsOf> = [];
  let offered: string[] = [];
  play(h, ["x"], (request) => {
    offered = request.tools.map((tool) => tool.name);
    seen = resultsOf(request);
    return seen.length > 0 ? { text: "Report" } : calls(
      call("write_file", { path: "new.txt", content: "x" }), call("edit_file", { path: "a.txt", old_text: "one", new_text: "two" }),
      call("run_command", { command: "echo hi > ran.txt", reason: "" }), call("start_process", { command: "echo hi > ran.txt", reason: "" }),
      call("mcp__srv__send", {}), call("read_web_page", { url: "https://example.com", reason: "" }), call("propose_plan", { plan: "x" }),
      call("ask_helpers", { tasks: [{ title: "deeper", task: "x" }] }), call("use_skill", { name: "x" }),
      call("read_file", { path: ".env" }), call("read_file", { path: "key.txt" }), call("check_file", { path: ".env" }), call("read_file", { path: "../../outside" }), call("toString", {}),
    );
  });
  const state = await h.run();
  expect(offered.toSorted()).toEqual(["check_file", "find_files", "list_dir", "read_file", "search_text"]);
  expect(seen).toHaveLength(14);
  expect(seen.every((result) => result.isError)).toBe(true);
  expect(JSON.stringify(h.provider.requests)).not.toMatch(/hunter2secret|nabc/);
  await expect(h.read("new.txt")).rejects.toThrow();
  await expect(h.read("ran.txt")).rejects.toThrow();
  expect(await h.read("a.txt")).toBe("one");
  expect(h.mcp.calls).toEqual([]);
  expect(state.changedFiles).toEqual([]);
});

test("the spending limit holds for helpers too", async () => {
  const h = await harness();
  h.limits.spendUsd = 0.04;
  play(h, ["a"], () => calls(call("list_dir", {})));
  const request = await h.runUntilAsked();
  expect(request.kind).toBe("spending");
  expect(h.provider.requests).toHaveLength(4);
  await h.reply(request, { decision: "allow" });
  await h.idle();
  expect(report(h)).toMatchObject({ isError: true, output: expect.stringContaining("spending limit") });
});

test("a helper that never ends is told to report, and then cut off", async () => {
  const h = await harness();
  play(h, ["a"], () => ({ text: "Looking", ...calls(call("list_dir", {})) }));
  await h.run();
  const helper = h.provider.requests.filter((r) => r.system.startsWith("You are a helper"));
  expect(helper).toHaveLength(30);
  expect(JSON.stringify(helper.at(-1)!.messages)).toContain("Write your report now");
  expect(report(h)).toMatchObject({ isError: true, output: expect.stringContaining("Looking") });
});

test("one helper fails, the other one reports, and stopping ends all", async () => {
  const h = await harness();
  play(h, ["bad", "good"], (_, title) => {
    if (title === "bad") throw new ProviderError("server", "It broke.");
    return { text: "Fine" };
  });
  await h.run();
  expect(report(h)).toMatchObject({ isError: false, output: "## bad (failed)\nThe model could not go on: It broke.\n\n## good\nFine" });

  const other = await harness();
  play(other, ["a", "b"], () => new Promise(() => {}));
  await other.service["session.send"]({ id: other.id, text: "go" });
  await until(() => other.provider.requests.length === 3);
  await other.service["session.stop"]({ id: other.id });
  expect(await other.idle()).toMatchObject({ running: false });
  expect(other.provider.requests).toHaveLength(3);
});
