import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { applyEdits, applyToFiles, describe, planFiles } from "../../src/core/workspace/edits.ts";
import { ProjectFiles } from "../../src/core/workspace/files.ts";
import { findFormatter, formatWithProject } from "../../src/core/workspace/format.ts";
import type { TextEdit } from "../../src/shared/protocol.ts";
import { put, startCore, tempDir, TestClient } from "./helpers.ts";

const edit = (line: number, from: number, to: number, newText: string, endLine = line): TextEdit =>
  ({ range: { start: { line, column: from }, end: { line: endLine, column: to } }, newText });

function open(files: Record<string, string>) {
  const root = tempDir(files);
  const ws = new ProjectFiles(root);
  onTestFinished(() => ws.close());
  return { root, ws, text: (name: string) => readFileSync(path.join(root, name), "utf8") };
}

test("edits go in from any order and keep line ends and the byte order mark", () => {
  expect(applyEdits("\uFEFFab\r\ncd\r\n", [edit(2, 1, 2, "X"), edit(1, 1, 2, "long"), edit(1, 3, 3, "!")])).toBe("\uFEFFlongb!\r\nXd\r\n");
  expect(applyEdits("a\nb", [edit(1, 2, 1, "", 2)])).toBe("ab");
  expect(applyEdits("a", [edit(2, 1, 1, "\n")]), "the end, as servers write it").toBe("a\n");
  for (const wrong of [[edit(1, 5, 6, "x")], [edit(3, 1, 1, "x")], [edit(1, 2, 1, "x")], [edit(1, 1, 3, "x"), edit(1, 2, 3, "y")], [edit(1, 0, 1, "x")]]) {
    expect(applyEdits("abc", wrong)).toBeNull();
  }
  expect(describe("let old = 1;\n", [edit(1, 5, 8, "new")])).toEqual([{ ...edit(1, 5, 8, "new"), oldText: "old", lead: "let ", tail: " = 1;" }]);
});

test("search and replace: a plan first, then only what was chosen", async () => {
  const { ws, text } = open({ "a.ts": "\uFEFFfoo(1); Foo(2)\r\nx foo\r\n", "sub/b.ts": "nothing\nfoo\n", "same.ts": "bar" });
  const { edits, truncated } = await ws.searchReplace({ query: "foo" }, "bar$1");
  expect(truncated).toBe(false);
  const { files, skipped } = await planFiles(ws, Map.groupBy(edits, (item) => item.path));
  expect(skipped).toEqual([]);
  expect(files.map((file) => [file.path, file.edits.length])).toEqual([["a.ts", 3], ["sub/b.ts", 1]]);
  expect(text("a.ts"), "a plan changes nothing").toContain("foo");
  const [a] = files;
  expect(await applyToFiles(ws, [{ ...a!, edits: [a!.edits[0]!, a!.edits[2]!] }])).toEqual({ changed: ["a.ts"], failed: [] });
  expect(text("a.ts")).toBe("\uFEFFbar$1(1); Foo(2)\r\nx bar$1\r\n");
  expect(text("sub/b.ts")).toContain("foo");
});

test("a regular expression fills in groups as String.replace does", async () => {
  const { ws } = open({ "a.txt": "john smith" });
  const replaced = async (query: string, replacement: string) =>
    (await ws.searchReplace({ query, regex: true }, replacement)).edits.map((item) => item.newText);
  expect(await replaced("(\\w+) (?<last>\\w+)", "$2, $1; $<last> $& $$ $3 $12\\n\\t")).toEqual(["smith, john; smith john smith $ $3 john2\n\t"]);
  expect(await replaced("^", "> ")).toEqual(["> "]);
  expect(await replaced("john", "john"), "no change is no edit").toEqual([]);
  await expect(ws.searchReplace({ query: "(", regex: true }, "")).rejects.toThrow();
  await expect(ws.searchReplace({ query: "^(\\w+\\s?)+$!", regex: true }, "x")).resolves.toMatchObject({ edits: [] });
});

test("nothing is written when one file changed since the plan, or is outside", async () => {
  const { root, ws, text } = open({ "a.txt": "one", "b.txt": "one" });
  const { files } = await planFiles(ws, Map.groupBy((await ws.searchReplace({ query: "one" }, "two")).edits, (item) => item.path));
  put(root, "b.txt", "one more");
  await expect(applyToFiles(ws, files)).rejects.toMatchObject({ code: "conflict" });
  expect(text("a.txt")).toBe("one");
  await expect(applyToFiles(ws, [files[0]!, files[0]!])).rejects.toThrow(/twice/);
  await expect(applyToFiles(ws, [files[0]!, { ...files[0]!, path: "../x" }])).rejects.toMatchObject({ code: "outside-project" });
  expect(text("a.txt")).toBe("one");
});

test("text in another encoding is left out and named", async () => {
  const { root, ws } = open({ "a.txt": "one" });
  put(root, "latin.txt", Buffer.from([0x6f, 0x6e, 0x65, 0xe9]));
  const plan = await planFiles(ws, Map.groupBy((await ws.searchReplace({ query: "one" }, "two")).edits, (item) => item.path));
  expect(plan.files.map((file) => file.path)).toEqual(["a.txt"]);
  expect(plan.skipped).toEqual(["latin.txt"]);
});

test("rename goes through all files, and stops at text that is not saved", async () => {
  const { server } = await startCore();
  const root = tempDir({
    "tsconfig.json": "{}", "a.ts": "export function total(): number { return 1; }\n", "b.ts": "import { total } from \"./a\";\ntotal();\n",
  });
  const client = await TestClient.connect(server);
  await client.call("project.open", { root });
  await client.call("project.trust", { trusted: true });
  const at = { path: "a.ts", position: { line: 1, column: 18 } };
  await client.call("lsp.open", { path: "a.ts", content: "export function total(): number { return 1; }\n" });
  await expect(client.call("lsp.rename", { ...at, newName: "a b" })).rejects.toThrow(/cannot be a name/);
  const { files } = await client.call("lsp.rename", { ...at, newName: "sum" });
  expect(files.map((file) => [file.path, file.edits.length]).sort()).toEqual([["a.ts", 1], ["b.ts", 2]]);
  await client.call("lsp.change", { path: "a.ts", content: "\nexport function total(): number { return 1; }\n" });
  await expect(client.call("lsp.rename", { path: "a.ts", position: { line: 2, column: 18 }, newName: "sum" })).rejects.toThrow(/not saved/);
  await client.call("lsp.change", { path: "a.ts", content: "export function total(): number { return 1; }\n" });
  await client.call("edits.apply", { files });
  expect(readFileSync(path.join(root, "b.ts"), "utf8")).toBe("import { sum } from \"./a\";\nsum();\n");

  const messy = "export  function sum( ){return 1}\n";
  await client.call("lsp.open", { path: "a.ts", content: messy });
  expect(await client.call("lsp.format", { path: "a.ts", content: messy, tabSize: 2, insertSpaces: true }))
    .toEqual({ by: "TypeScript", content: "export function sum() { return 1 }\n" });
  expect(await client.call("lsp.format", { path: "x.py", content: "x=1", tabSize: 2, insertSpaces: true })).toBeNull();
  await client.call("project.trust", { trusted: false });
  await expect(client.call("lsp.format", { path: "a.ts", content: messy, tabSize: 2, insertSpaces: true })).rejects.toThrow();
}, 40_000);

test("the project's own formatter is found from the file upwards, and its failure is said", async () => {
  const root = tempDir({
    "node_modules/prettier/package.json": JSON.stringify({ bin: "./bin.cjs" }),
    "node_modules/prettier/bin.cjs": `
      const file = process.argv[3];
      let text = "";
      process.stdin.on("data", (part) => { text += part; }).on("end", () => {
        if (text.includes("broken")) { console.error("SyntaxError: line 1"); process.exit(2); }
        if (!text.includes("quiet")) process.stdout.write(require("node:path").basename(file) + ":" + text.trim() + "\\n");
      });`,
  });
  mkdirSync(path.join(root, "src/deep"), { recursive: true });
  const run = (file: string, text: string) => formatWithProject(root, file, text, () => ({ ...process.env }));
  expect(await run("src/deep/a.ts", " x ")).toEqual({ by: "Prettier", content: "a.ts:x\n" });
  expect(await run("a.txt", "x")).toBeNull();
  await expect(run("a.ts", "broken")).rejects.toThrow("Prettier could not format a.ts. SyntaxError: line 1");
  await expect(run("a.ts", "quiet")).rejects.toThrow(/empty text/);

  const python = process.platform === "win32" ? "venv/Scripts/black.exe" : "venv/bin/black";
  put(root, python, "");
  if (process.platform !== "win32") chmodSync(path.join(root, python), 0o755);
  expect(findFormatter(root, "src/a.py")).toMatchObject({ name: "Black" });
  writeFileSync(path.join(root, "biome.json"), "{}");
  expect(findFormatter(root, "a.ts"), "without Biome itself").toMatchObject({ name: "Prettier" });
});
