import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, symlinkSync } from "node:fs";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { Project } from "../../src/core/project.ts";
import { FakeClient, find, put, SLOW, startService, tempDir, waitFor } from "./helpers.ts";

vi.setConfig({ testTimeout: SLOW * 2 });

const MAIN = `import { total } from "./b.ts";
const wrong: string = total(1);
const cat = "\u{1F600}"; const n: number = cat;
addTa
`;
const B = `/** Adds up. See {@link addTax}. */
export function total(count: number): number { return count; }
/** Puts **tax** on it. */
export function addTax(cents: number, country?: string): number { return cents; }
`;
const project = () => tempDir({
  "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true, allowImportingTsExtensions: true } }),
  "src/a.ts": MAIN,
  "src/b.ts": B,
});

test("errors, definition, references, hover, signature and completion", async () => {
  const { service, diagnostics, stateOf } = startService(project());
  const client = new FakeClient();
  expect(stateOf("typescript")).toBe("off");
  service.open(client, "src/a.ts", MAIN);
  expect(stateOf("typescript")).toBe("starting");

  // Asked while the server is still starting.
  expect(await service.definition("src/a.ts", find(MAIN, "total(1)"))).toEqual([
    { path: "src/b.ts", range: { start: { line: 2, column: 17 }, end: { line: 2, column: 22 } } },
  ]);
  const items = await waitFor(() => diagnostics.get("src/a.ts"), SLOW);
  const errors = items.filter((item) => item.severity === "error");
  expect(errors.map((item) => [item.code, item.range.start])).toEqual([
    ["2322", find(MAIN, "wrong")],
    // The emoji before it counts as two.
    ["2322", find(MAIN, "n: number")],
    ["2304", { line: 4, column: 1 }],
  ]);

  const references = await service.references("src/a.ts", find(MAIN, "total(1)"));
  expect(references.map((place) => place.path).sort()).toEqual(["src/a.ts", "src/a.ts", "src/b.ts"]);

  const hover = await service.hover(client, "src/a.ts", find(MAIN, "total(1)"));
  expect(hover?.markdown).toContain("function total(count: number): number");
  expect(hover?.markdown).toContain("Adds up");
  expect(hover?.markdown, "addresses on this computer stay out").not.toContain("file:");

  expect(await service.signature(client, "src/a.ts", find(MAIN, "total(", true))).toMatchObject({
    signatures: [{ label: "total(count: number): number", parameters: [{ label: "count: number" }] }], activeParameter: 0,
  });

  const { items: found, incomplete } = await service.completion(client, "src/a.ts", find(MAIN, "addTa", true));
  const tax = found.find((item) => item.label === "addTax");
  expect(tax).toMatchObject({
    insertText: "addTax", kind: 3, range: { start: { line: 4, column: 1 }, end: { line: 4, column: 6 } },
    additionalEdits: [{ range: { start: { line: 1, column: 10 } }, newText: "addTax, " }],
  });
  service.change(client, "src/a.ts", MAIN.replace("addTa", "tota"));
  const { items: totals } = await service.completion(client, "src/a.ts", { line: 4, column: 5 });
  expect(totals[0]).toMatchObject({ label: "total", documentation: expect.stringContaining("Adds up") });
  // Only names that fit what is typed, so more letters or fewer need a new list.
  expect(incomplete).toBe(true);
  expect(found.some((item) => item.label === "parseInt")).toBe(false);
});

test("lib files and other places outside the project are left out", async () => {
  const text = "[1].map(String);\n";
  const { service } = startService(tempDir({ "a.ts": text }));
  service.open(new FakeClient(), "a.ts", text);
  expect(await service.definition("a.ts", find(text, "map"))).toEqual([]);
});

test("members and triggers", async () => {
  const text = "const box = { height: 1, width: 2 };\nbox.\n";
  const { service } = startService(tempDir({ "a.ts": text }));
  const client = new FakeClient();
  service.open(client, "a.ts", text);
  const at = find(text, "box.\n");
  const answer = await service.completion(client, "a.ts", { line: at.line, column: 5 }, ".");
  expect(answer.items.map((item) => item.label)).toEqual(["height", "width"]);
  expect((await service.completion(client, "a.ts", { line: 2, column: 5 }, "%")).items).toEqual([]);
});

test("changes, edits to other open files, and changes on disk", async () => {
  const root = project();
  const { service, diagnostics } = startService(root, { limits: { renewMs: 0 } });
  const client = new FakeClient();
  const text = "import { total } from \"./b.ts\";\nimport { late } from \"./new/late.ts\";\nexport const s: string = total(late);\n";
  service.open(client, "src/a.ts", "const x = 1;\n");
  service.change(client, "src/a.ts", text);
  const codes = () => diagnostics.get("src/a.ts")?.filter((item) => item.severity === "error").map((item) => item.code).join();
  await waitFor(() => codes() === "2307,2322", SLOW);

  service.open(client, "src/b.ts", B);
  service.change(client, "src/b.ts", B.replace("): number { return count", "): string { return `${count}`"));
  await waitFor(() => codes() === "2307", SLOW);

  put(root, "src/new/late.ts", "export const late = 1;\n");
  service.filesChanged(["src/new", "src/new/late.ts"]);
  await waitFor(() => codes() === undefined || codes() === "", SLOW);
  put(root, "src/new/late.ts", "export const late = \"\";\n");
  service.filesChanged(["src/new/late.ts"]);
  await waitFor(() => codes() === "2345", SLOW);
  renameSync(path.join(root, "src/new"), path.join(root, "src/old"));
  service.filesChanged(["src/new", "src/old"]);
  await waitFor(() => codes() === "2307", SLOW);

  // "Anything may have changed" starts the server again.
  renameSync(path.join(root, "src/old"), path.join(root, "src/new"));
  put(root, "src/new/late.ts", "export const late = 1;\n");
  service.filesChanged([""]);
  await waitFor(() => codes() === undefined || codes() === "", SLOW);
});

test("spaces, unicode and special characters in names, Windows line ends, a linked root", async () => {
  const real = tempDir({ "my dir/#caf\u00e9 100%.ts": "export const \u{20BB7}\u91CE = 1;\r\n", "my dir/b.ts": "" });
  const link = path.join(tempDir(), "link");
  symlinkSync(real, link);
  // The core opens projects by their real path.
  const { service, diagnostics } = startService(await Project.locate(link));
  const text = "import { \u{20BB7}\u91CE } from \"./#caf\u00e9 100%.ts\";\r\n\r\nexport const \u{1F9D1}: 1 = 1; export const x: string = \u{20BB7}\u91CE;\r\n";
  service.open(new FakeClient(), "my dir/b.ts", text);
  const lines = text.split("\r\n");
  expect(await service.definition("my dir/b.ts", { line: 3, column: lines[2]!.lastIndexOf("\u{20BB7}") + 1 })).toEqual([
    { path: "my dir/#caf\u00e9 100%.ts", range: { start: { line: 1, column: 14 }, end: { line: 1, column: 17 } } },
  ]);
  const items = await waitFor(() => diagnostics.get("my dir/b.ts"), SLOW);
  expect(items.find((item) => item.code === "2322")?.range.start).toEqual({ line: 3, column: lines[2]!.indexOf("x: string") + 1 });
});

test("a crash is followed by a restart with the same documents", async () => {
  const { service, diagnostics, states, stateOf } = startService(project());
  const client = new FakeClient();
  service.open(client, "src/a.ts", MAIN);
  await waitFor(() => diagnostics.get("src/a.ts"), SLOW);
  if (process.platform === "linux") {
    const children = readFileSync(`/proc/${process.pid}/task/${process.pid}/children`, "utf8").trim().split(" ");
    const server = children.find((pid) => execFileSync("ps", ["-o", "args=", "-p", pid], { encoding: "utf8" }).includes("--lsp"));
    process.kill(Number(server), "SIGKILL");
    await waitFor(() => stateOf("typescript") !== "ready", SLOW);
    service.change(client, "src/a.ts", MAIN.replace("n: number", "n: string"));
    // Waits for the new server.
    expect(await service.definition("src/a.ts", find(MAIN, "total(1)"))).toHaveLength(1);
    expect(states).toEqual(["typescript starting", "typescript ready", "typescript starting", "typescript ready"]);
    await waitFor(() => diagnostics.get("src/a.ts")?.filter((item) => item.code === "2322").length === 1, SLOW);
  }
});

test("nothing is downloaded for JavaScript files", async () => {
  const text = "const express = require(\"express\");\nexpress.\n";
  const cache = tempDir();
  const { service, stateOf } = startService(tempDir({ "a.js": text, "package.json": "{\"dependencies\":{\"express\":\"*\"}}" }), {
    childEnv: () => ({ ...process.env, XDG_CACHE_HOME: cache, HOME: cache, USERPROFILE: cache, LOCALAPPDATA: cache }),
  });
  const client = new FakeClient();
  service.open(client, "a.js", text);
  await service.completion(client, "a.js", { line: 2, column: 9 });
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(stateOf("typescript")).toBe("ready");
  expect(existsSync(path.join(cache, "typescript"))).toBe(false);
});
