import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { covers, splitCommand } from "../../src/core/agent/hooks.ts";
import { paramSchemas } from "../../src/core/schemas.ts";
import { call, calls, harness } from "./helpers.ts";

const node = process.execPath;
/** Puts what it was called with into a file next to the project, and the text in capitals. */
const SHOUT = `
const fs = require("node:fs");
const [file, ...rest] = process.argv.slice(2);
fs.appendFileSync(__dirname + "/../calls.txt", JSON.stringify([file, ...rest]) + "\\n");
fs.writeFileSync(file, fs.readFileSync(file, "utf8").toUpperCase());
`;
const write = (file: string, content: string) => call("write_file", { path: file, content });

async function withHook(files: string, command: string) {
  const h = await harness();
  await h.write("shout.cjs", SHOUT);
  h.project.hooks = [{ files, command }];
  await h.service["session.setMode"]({ id: h.id, mode: "auto-edit" });
  const seen = async (): Promise<string[][]> => (await readFile(path.join(h.root, "../calls.txt"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
  return { h, seen };
}

test("a command is split into words, and is no shell line", () => {
  expect(splitCommand("npx prettier --write {file}")).toEqual(["npx", "prettier", "--write", "{file}"]);
  expect(splitCommand(`  "C:\\Program Files\\x.exe"  'a b'c "" `)).toEqual(["C:\\Program Files\\x.exe", "a bc", ""]);
  expect(splitCommand("a && b | c > d")).toEqual(["a", "&&", "b", "|", "c", ">", "d"]);
  for (const bad of ["", "  ", "\"\"", "a \"b", "it's"]) expect(splitCommand(bad)).toBeNull();
  const ok = (hooks: unknown) => paramSchemas["project.setHooks"].safeParse(hooks).success;
  expect(ok([{ files: "*.ts", command: "npx x {file}" }])).toBe(true);
  for (const bad of [{ files: "", command: "x" }, { files: "*", command: "" }, { files: "*", command: "a\nb" }, { files: "*", command: "a \"b" }, { files: "*" }]) expect(ok([bad])).toBe(false);
});

test("patterns are those of .gitignore", () => {
  const does = (files: string, file: string) => covers({ files, command: "x" }, file);
  expect(does("*.ts, *.tsx", "src/a.tsx")).toBe(true);
  expect(does("*.ts", "src/a.tsx")).toBe(false);
  expect(does("src/** !src/gen/**", "src/a.go")).toBe(true);
  expect(does("src/** !src/gen/**", "src/gen/a.go")).toBe(false);
  expect(does("/*.md", "docs/a.md")).toBe(false);
});

test("a formatter runs after each edit of the agent, and the model is told", async () => {
  const { h, seen } = await withHook("*.txt", `"${node}" shout.cjs {file} "two words"`);
  h.provider.steps.push(calls(write("a.txt", "quiet"), write("b.md", "quiet"), write("c.txt", "LOUD")));
  await h.run();
  expect(await h.read("a.txt")).toBe("QUIET");
  expect(await h.read("b.md")).toBe("quiet");
  expect(await seen()).toEqual([[path.join(h.root, "a.txt"), "two words"], [path.join(h.root, "c.txt"), "two words"]]);
  const [a, b, c] = h.provider.results.map((result) => result.output);
  expect(a).toMatch(/^Created a\.txt\.[\s\S]*then changed the file\. Read it again/);
  expect([b, c]).toEqual(["Created b.md.", "Created c.txt."]);
  const activity = await h.service["session.activity"]({ id: h.id });
  expect(activity.filter((entry) => entry.summary.startsWith("After editing"))).toHaveLength(2);
  // Undo gives back what was there before the edit, not before the formatter.
  await h.service["session.undo"]({ id: h.id, scope: "all" });
  expect(existsSync(path.join(h.root, "a.txt"))).toBe(false);
});

test("a name that the agent chose cannot become a command or an option", async () => {
  const { h, seen } = await withHook("*", `"${node}" shout.cjs {file}`);
  const names = process.platform === "win32" ? ["a & echo x.txt", "%PATH%.txt", "--version"]
    : ["a; touch pwned", "$(touch pwned)", "`touch pwned`", "a\ntouch pwned", "\" && touch pwned \"", "--version", "$& {file} $1"];
  h.provider.steps.push(calls(...names.map((name) => write(name, "x"))));
  await h.run();
  expect((await seen()).map(([file]) => file)).toEqual(names.map((name) => path.join(h.root, name)));
  expect(existsSync(path.join(h.root, "pwned"))).toBe(false);
});

test("a failure reaches the model, but not what it says about a file with secrets", async () => {
  const { h } = await withHook("*", `"${node}" -e "console.log('line ' + 3 + ' is wrong'); process.exit(2)"`);
  h.provider.steps.push(calls(write("a.txt", "x"), write(".env", "TOKEN=1")));
  await h.run();
  const [a, env] = h.provider.results.map((result) => result.output);
  expect(a).toMatch(/failed for this file \(exit code 2\):\nline 3 is wrong/);
  expect(env).toContain("exit code 2");
  expect(env).not.toContain("line 3");
  h.project.hooks = [{ files: "*", command: "no-such-program-here {file}" }];
  h.provider.steps.push(calls(write("b.txt", "x")));
  await h.run();
  expect(h.provider.results[0]!.output).toContain("could not be started");
  expect(h.provider.results[0]!.isError).toBe(false);
});

test("no command runs without trust, against a rule, or for an edit that was refused", async () => {
  const { h, seen } = await withHook("*", `"${node}" shout.cjs {file}`);
  h.project.rules.deny = [`"${node}" *`];
  h.provider.steps.push(calls(write("a.txt", "x")));
  const state = await h.run();
  expect(state.transcript.some((item) => item.type === "notice" && /denies it/.test(item.text))).toBe(true);
  h.project.rules.deny = [];
  h.project.trusted = false;
  h.provider.steps.push(calls(write("b.txt", "x")));
  await h.reply(await h.runUntilAsked(), { decision: "allow" });
  await h.idle();
  h.project.trusted = true;
  h.provider.steps.push(calls(write("c.txt", "x")));
  await h.reply(await h.runUntilAsked(), { decision: "deny" });
  await h.idle();
  expect(await h.read("b.txt")).toBe("x");
  expect(await seen()).toEqual([]);
});
