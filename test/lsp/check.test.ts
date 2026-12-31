import { expect, test, vi } from "vitest";
import { FakeClient, SLOW, startService, tempDir } from "./helpers.ts";

vi.setConfig({ testTimeout: SLOW * 2 });
const opts = () => ({ signal: new AbortController().signal, timeoutMs: SLOW });

test.each([
  ["typescript", "a.ts", "const a: number = 1;\n", "const a: number = \"x\";\n", "2322"],
  ["python", "a.py", "a: int = 1\n", "a: int = \"x\"\n", "reportAssignmentType"],
])("%s: the errors of a text, before and after an edit", async (_, file, good, bad, code) => {
  const { service } = startService(tempDir({ [file]: good }));
  const check = service.check(file)!;
  expect(await check.errors(good, opts())).toEqual([]);
  expect((await check.errors(bad, opts()))!.map((item) => item.code)).toEqual([code]);
  expect(await check.errors(good, opts())).toEqual([]);
  check.end();
  // Closed and opened again, it is not answered from memory.
  const again = service.check(file)!;
  expect((await again.errors(bad, opts()))!.map((item) => item.code)).toEqual([code]);
  again.end();
});

test("a file that was just written is known to the files that import it", async () => {
  const root = tempDir({ "a.ts": "import { b } from \"./b.js\";\nb();\n" });
  const { service } = startService(root);
  const a = service.check("a.ts")!;
  expect(await a.errors("import { b } from \"./b.js\";\nb();\n", opts())).toHaveLength(1);
  const { put } = await import("./helpers.ts");
  put(root, "b.ts", "export function b(): void {}\n");
  const b = service.check("b.ts")!;
  expect(await b.errors("export function b(): void {}\n", { ...opts(), written: true })).toEqual([]);
  b.end();
  expect(await a.errors("import { b } from \"./b.js\";\nb();\n", opts())).toEqual([]);
  a.end();
});

test("a window's own text goes first, other files have no check, and a stopped check ends", async () => {
  const { service } = startService(tempDir({ "a.ts": "" }));
  expect(service.check("a.txt")).toBeNull();
  const client = new FakeClient();
  const check = service.check("a.ts")!;
  const answer = check.errors("const a: number = \"x\";\n", opts());
  await Promise.resolve();
  setTimeout(() => service.open(client, "a.ts", "let other = 1;\n"), 1);
  expect(await answer).toBeNull();
  expect(await check.errors("", { ...opts(), signal: AbortSignal.abort() })).toBeNull();
  check.end();
});
