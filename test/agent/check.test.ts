import { expect, test } from "vitest";
import type { Diagnostic } from "../../src/shared/protocol.ts";
import { call, calls, type Harness, harness } from "./helpers.ts";

const error = (message: string, line = 1): Diagnostic => ({
  severity: "error", message, code: "2322", range: { start: { line, column: 1 }, end: { line, column: 2 } },
});

/** A language server that finds an error in each line that says "bad". */
function support(h: Harness) {
  const seen: { path: string; text: string; written: boolean }[] = [];
  const open = new Set<string>();
  h.checkFile = (path) => {
    open.add(path);
    return {
      errors: async (text, { written }) => {
        seen.push({ path, text, written: written ?? false });
        return text.split("\n").flatMap((line, i) => (line.startsWith("bad") ? [error(line, i + 1)] : []));
      },
      end: () => void open.delete(path),
    };
  };
  return { seen, open };
}

async function auto(options = {}): Promise<Harness> {
  const h = await harness(options);
  await h.service["session.setMode"]({ id: h.id, mode: "auto-edit" });
  return h;
}

test("an edit's result lists only the errors that it brought", async () => {
  const h = await auto();
  const { seen, open } = support(h);
  await h.write("a.ts", "bad old\nfine\n");
  h.provider.steps.push(calls(call("edit_file", { path: "a.ts", old_text: "bad old\nfine", new_text: "more\nbad old\nbad new" })));
  await h.run();
  const [result] = h.provider.results;
  expect(result).toMatchObject({ isError: false });
  expect(result!.output).toContain("line 3, column 1: bad new (2322)");
  expect(result!.output).not.toContain("bad old");
  expect(seen.map((item) => item.written)).toEqual([false, true]);
  expect(open.size).toBe(0);

  h.provider.steps.push(calls(call("edit_file", { path: "a.ts", old_text: "bad new", new_text: "good" })));
  await h.run();
  expect(h.provider.results[0]!.output).toBe("Changed a.ts.");
});

test("an edit is saved when the language server fails, and the file is let go", async () => {
  const h = await auto();
  let ended = 0;
  h.checkFile = () => ({ errors: async () => { throw new Error("crash"); }, end: () => void ended++ });
  await h.write("a.ts", "one");
  h.provider.steps.push(calls(call("write_file", { path: "a.ts", content: "two" })));
  await h.run();
  expect(await h.read("a.ts")).toBe("two");
  expect(h.provider.results[0]!.output).toBe("Changed a.ts.");
  expect(ended).toBeGreaterThan(0);
});

test("nothing is said about files that may hold keys, nor in an untrusted project", async () => {
  const h = await auto();
  const { seen } = support(h);
  const key = "bad -----BEGIN PRIVATE KEY-----";
  await h.write("key.ts", key);
  await h.write(".env.ts", "bad x");
  h.provider.steps.push(calls(
    call("write_file", { path: "key.ts", content: "bad y" }), call("write_file", { path: ".env.ts", content: "bad y" }),
    call("write_file", { path: "new.ts", content: key }), call("check_file", { path: "new.ts" }), call("check_file", { path: ".env.ts" }),
  ));
  await h.run();
  expect(seen).toEqual([]);
  for (const { output } of h.provider.results) expect(output).not.toContain("bad");

  const untrusted = await harness({ trusted: false });
  const other = support(untrusted);
  await untrusted.write("a.ts", "bad");
  untrusted.provider.steps.push(calls(call("check_file", { path: "a.ts" })));
  await untrusted.run();
  expect(untrusted.provider.results[0]).toMatchObject({ isError: true });
  expect(other.seen).toEqual([]);
});

test("check_file runs without a question, also in plan mode", async () => {
  const h = await harness();
  await h.service["session.setMode"]({ id: h.id, mode: "plan" });
  support(h);
  await h.write("a.ts", "bad");
  await h.write("b.ts", "good");
  h.provider.steps.push(calls(call("check_file", { path: "a.ts" }), call("check_file", { path: "b.ts" })));
  await h.run();
  expect(h.provider.results.map((result) => result.output)).toEqual(["line 1, column 1: bad (2322)", "No errors found in b.ts."]);
});
