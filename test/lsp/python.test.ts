import { expect, test, vi } from "vitest";
import { FakeClient, find, put, SLOW, startService, tempDir, waitFor } from "./helpers.ts";

vi.setConfig({ testTimeout: SLOW * 2 });

const MAIN = `from util import helper
x: int = helper("a")
cat = "\u{1F600}"; n: int = cat
def twice(text: str) -> str:
    return hel
`;
const UTIL = `def helper(text: str, times: int = 1) -> str:
    """Says it."""
    return text
`;

test("errors, definition, references, hover, signature and completion", async () => {
  const root = tempDir({ "main.py": MAIN, "util.py": UTIL });
  const { service, diagnostics, stateOf, states } = startService(root);
  const client = new FakeClient();
  service.open(client, "main.py", MAIN);
  expect(await service.definition("main.py", find(MAIN, "helper(\"a"))).toEqual([
    { path: "util.py", range: { start: { line: 1, column: 5 }, end: { line: 1, column: 11 } } },
  ]);
  const items = await waitFor(() => diagnostics.get("main.py"), SLOW);
  const errors = items.filter((item) => item.severity === "error");
  expect(errors.map((item) => item.code)).toEqual(["reportAssignmentType", "reportAssignmentType", "reportUndefinedVariable"]);
  expect(errors[1]!.range.start).toEqual({ line: 3, column: MAIN.split("\n")[2]!.lastIndexOf("cat") + 1 });

  const references = await service.references("main.py", find(MAIN, "helper(\"a"));
  expect(references.map((place) => place.path).sort()).toEqual(["main.py", "main.py", "util.py"]);
  const hover = await service.hover(client, "main.py", find(MAIN, "helper(\"a"));
  expect(hover?.markdown).toContain("def helper(");
  expect(hover?.markdown).toContain("Says it.");
  expect(await service.signature(client, "main.py", find(MAIN, "helper(", true))).toMatchObject({
    signatures: [{ parameters: [{ label: "text: str" }, { label: "times: int = 1" }] }], activeParameter: 0,
  });
  const names = await service.completion(client, "main.py", find(MAIN, "    return hel", true));
  expect(names.items.find((item) => item.label === "helper")).toMatchObject({ insertText: "helper", documentation: expect.stringContaining("Says it.") });

  // Pyright offers names of files that it has read already.
  service.change(client, "main.py", "print(1)\nhelpe");
  const imports = await service.completion(client, "main.py", { line: 2, column: 6 });
  expect(imports.items.find((item) => item.label === "helper")?.additionalEdits?.map((edit) => edit.newText).join("")).toContain("from util import helper");

  // A new file on disk settles an import.
  service.change(client, "main.py", "from late import value\nprint(value)\n");
  await waitFor(() => diagnostics.get("main.py")?.some((item) => item.code === "reportMissingImports"), SLOW);
  put(root, "late.py", "value = 1\n");
  service.filesChanged(["late.py"]);
  await waitFor(() => diagnostics.get("main.py")?.length === 0, SLOW);

  service.close(client, "main.py");
  expect(stateOf("python")).toBe("ready");
  service.stop();
  expect(states).toEqual(["python starting", "python ready", "python off"]);
});
