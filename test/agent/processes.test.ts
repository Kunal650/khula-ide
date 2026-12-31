import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { makeSample } from "../../src/core/sample.ts";
import { call, calls, type Harness, harness, onCleanup, until } from "./helpers.ts";

const start = (command: string) => call("start_process", { command, reason: "test" });
/** A server that writes its process id to a file, says so and goes on. */
const SERVER = "node server.mjs";
const setUp = async (options = {}): Promise<Harness> => {
  const h = await harness(options);
  await h.write("server.mjs", 'import { writeFileSync } from "node:fs";\nwriteFileSync("pid", String(process.pid));\nconsole.log("listening");\nsetInterval(() => {}, 1000);\nprocess.stdin.resume();\n');
  return h;
};
const alive = async (h: Harness): Promise<boolean> => {
  const pid = Number(await h.read("pid"));
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const gone = (h: Harness) => until(async () => !(await alive(h)));
const outputs = (h: Harness) => h.provider.results.map((r) => r.output);

describe("processes that keep running", () => {
  test("start after a yes, outlive the turn, are read and stopped", async () => {
    const h = await setUp();
    h.provider.steps.push(calls(start(SERVER)));
    const request = await h.runUntilAsked();
    expect(request).toMatchObject({ kind: "command", command: SERVER, keepsRunning: true });
    await h.reply(request, { decision: "allow" });
    const state = await h.idle();
    expect(outputs(h)[0]).toMatch(/listening[\s\S]*Process p1 is running/);
    expect(state.processes).toMatchObject([{ id: "p1", command: SERVER }]);
    expect(await alive(h)).toBe(true);
    h.provider.steps.push(calls(call("read_process", { process: "p1", wait_seconds: 0 }), call("stop_process", { process: "p1" }), call("read_process", { process: "p1" })));
    expect((await h.run()).processes).toEqual([]);
    expect(outputs(h)[0]).toContain("(no new output)");
    expect(outputs(h)[2]).toContain("It was stopped");
    await gone(h);
  });

  test("the person can stop one, and the agent is told", async () => {
    const h = await setUp();
    h.project.rules.allow.push(SERVER);
    h.provider.steps.push(calls(start(SERVER)));
    await h.run();
    await h.service["session.stopProcess"]({ id: h.id, process: "p1" });
    await gone(h);
    await h.run("And now?");
    expect(JSON.stringify(h.provider.last.messages.at(-1))).toContain("The person stopped process p1");
  });

  test.each(["shutdown", "delete"] as const)("end on %s", async (how) => {
    const h = await setUp();
    h.project.rules.allow.push(SERVER);
    h.provider.steps.push(calls(start(SERVER)));
    await h.run();
    expect(await alive(h)).toBe(true);
    if (how === "shutdown") await h.service.shutdown(); else await h.service["session.delete"]({ id: h.id });
    await gone(h);
  });

  test("one that ends at once is an error with its output", async () => {
    const h = await harness();
    h.project.rules.allow.push("node *");
    h.provider.steps.push(calls(start("node missing.mjs")));
    await h.run();
    expect(h.provider.results[0]).toMatchObject({ isError: true });
    expect(outputs(h)[0]).toMatch(/missing\.mjs[\s\S]*exit code 1/);
  });

  test("no more than five", async () => {
    const h = await setUp();
    h.project.rules.allow.push(SERVER);
    h.provider.steps.push(calls(...Array.from({ length: 6 }, () => start(SERVER))));
    expect((await h.run()).processes).toHaveLength(5);
    expect(outputs(h)[5]).toContain("running already");
  }, 20_000);
});

describe("starting a process gets around nothing", () => {
  const refusals: [string, (h: Harness) => unknown, string][] = [
    ["a deny rule", (h) => { h.project.rules = { allow: ["node *"], deny: ["node *"] }; }, "deny this command"],
    ["plan mode", (h) => { h.project.rules.allow.push(SERVER); return h.service["session.setMode"]({ id: h.id, mode: "plan" }); }, "plan"],
    ["restricted mode", (h) => { h.project.trusted = false; h.project.rules.allow.push(SERVER); }, "trusted"],
  ];
  test.each(refusals)("%s", async (_, prepare, words) => {
    const h = await setUp();
    await prepare(h);
    h.provider.steps.push(calls(start(SERVER)));
    const state = await h.run();
    expect(outputs(h)[0]).toContain(words);
    expect(state.processes).toEqual([]);
    expect(await readdir(h.root)).not.toContain("pid");
  });

  test("auto-edit still asks, and a no starts nothing", async () => {
    const h = await setUp();
    await h.service["session.setMode"]({ id: h.id, mode: "auto-edit" });
    h.provider.steps.push(calls(start(SERVER)));
    await h.reply(await h.runUntilAsked(), { decision: "deny" });
    expect((await h.idle()).processes).toEqual([]);
    expect(await readdir(h.root)).not.toContain("pid");
  });

  test("a rule for one command does not cover a longer one", async () => {
    const h = await setUp();
    h.project.rules.allow.push(SERVER);
    h.provider.steps.push(calls(start(`${SERVER} & touch other`)));
    const request = await h.runUntilAsked();
    expect(request).toMatchObject({ keepsRunning: true });
    await h.reply(request, { decision: "deny" });
    await h.idle();
  });
});

describe("the sample project", () => {
  const folder = async (): Promise<string> => {
    const dir = await mkdtemp(path.join(tmpdir(), "khula-sample-"));
    onCleanup(() => rm(dir, { recursive: true, force: true }));
    return dir;
  };
  test("is made once, and what the person changed in it stays", async () => {
    const root = path.join(await folder(), "Khula sample");
    expect(await makeSample(root)).toEqual({ root, created: true });
    await writeFile(path.join(root, "basket.mjs"), "mine");
    expect(await makeSample(root)).toEqual({ root, created: false });
    expect(await readFile(path.join(root, "basket.mjs"), "utf8")).toBe("mine");
  });
  test("a folder that was there with something in it is not counted as made by Khula", async () => {
    const dir = await folder();
    await mkdir(path.join(dir, "other"));
    await writeFile(path.join(dir, "other", "package.json"), "{}");
    await symlink(path.join(dir, "other"), path.join(dir, "link"), "junction");
    expect((await makeSample(path.join(dir, "link"))).created).toBe(false);
    expect(await readdir(path.join(dir, "other"))).toEqual(["package.json"]);
  });
});
