/** With the real gopls, where there is one: KHULA_GOPLS=/path/to/gopls npx vitest run test/lsp/go.test.ts */
import { expect, test } from "vitest";
import { FakeClient, find, startService, tempDir, waitFor } from "./helpers.ts";

const { KHULA_GOPLS } = process.env;
const MAIN = `package main

import "fmt"

// Twice says it two times.
func Twice(text string) string { return text + text }

func main() {
	var n int = Twice("a")
	fmt.Println(n)
	fmt.
}
`;

test.skipIf(!KHULA_GOPLS)("errors, completion, places, rename and format in a Go project", { timeout: 90_000 }, async () => {
  const root = tempDir({ "go.mod": "module example.com/x\n\ngo 1.21\n", "main.go": MAIN });
  const { service, diagnostics, stateOf } = startService(root, { own: [{ name: "Go", extensions: [".go"], command: KHULA_GOPLS!, args: [] }] });
  const client = new FakeClient();
  service.open(client, "main.go", MAIN);
  await waitFor(() => stateOf("Go") === "ready", 60_000);
  const names = await service.completion(client, "main.go", find(MAIN, "\tfmt.\n", false).line === 11 ? { line: 11, column: 6 } : { line: 1, column: 1 }, ".");
  expect(names.items.map((item) => item.label)).toContain("Println");
  const fixed = MAIN.replace("\tfmt.\n", "");
  service.change(client, "main.go", fixed);
  const errors = await waitFor(() => diagnostics.get("main.go")?.some((item) => /cannot use Twice/.test(item.message)) && diagnostics.get("main.go"), 60_000);
  expect(errors[0]!.range.start.line).toBe(9);
  expect((await service.hover(client, "main.go", find(fixed, "Twice(\"a")))?.markdown).toContain("Twice says it two times.");
  expect((await service.definition("main.go", find(fixed, "Twice(\"a")))[0]).toMatchObject({ path: "main.go", range: { start: { line: 6 } } });
  expect([...(await service.rename("main.go", find(fixed, "Twice(\"a"), "Double")).values()].flat()).toHaveLength(3); // The comment too.
  expect(await service.format(client, "main.go", fixed.replace("n int =", "n   int  ="), { tabSize: 4, insertSpaces: false })).toEqual({ content: fixed, by: "Go" });
  // What the agent asks after an edit.
  service.close(client, "main.go");
  const check = service.check("main.go")!;
  const found = await check.errors(fixed.replace("Twice(\"a\")", "1"), { signal: new AbortController().signal, timeoutMs: 30_000, written: false });
  expect(found).toEqual([]);
  expect((await check.errors(fixed, { signal: new AbortController().signal, timeoutMs: 30_000, written: false }))?.length).toBe(1);
  check.end();
});
