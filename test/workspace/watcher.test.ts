import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { Watcher } from "../../src/core/workspace/watcher.ts";
import { tempDir, waitFor } from "./helpers.ts";

async function open(root: string, options: { maxDirs?: number } = {}) {
  const calls: string[][] = [];
  const watcher = new Watcher(root, { onChange: (paths) => calls.push(paths), ...options });
  onTestFinished(() => watcher.close());
  await watcher.ready;
  return { watcher, calls, seen: (name: string) => waitFor(() => calls.flat().includes(name)) };
}

test("reports changes, also in new folders, and ignores node_modules and .git", async () => {
  const root = tempDir({ "src/a.ts": "", "node_modules/m/a.js": "", ".git/index": "" });
  const { calls, seen } = await open(root);
  writeFileSync(path.join(root, "node_modules/m/a.js"), "x");
  writeFileSync(path.join(root, ".git/index"), "x");
  writeFileSync(path.join(root, "src/a.ts"), "x");
  await seen("src/a.ts");
  mkdirSync(path.join(root, "new/deep"), { recursive: true });
  writeFileSync(path.join(root, "new/deep/early.ts"), "x");
  await seen("new/deep/early.ts");
  writeFileSync(path.join(root, "new/deep/late.ts"), "x");
  await seen("new/deep/late.ts");
  renameSync(path.join(root, "new"), path.join(root, "moved"));
  // One handle for the whole tree reports a moved folder, but not what is in it.
  await seen(process.platform === "linux" ? "moved/deep/late.ts" : "moved");
  writeFileSync(path.join(root, "moved/deep/after.ts"), "x");
  await seen("moved/deep/after.ts");
  rmSync(path.join(root, "moved"), { recursive: true });
  await seen("moved");
  expect(calls.flat().filter((p) => /node_modules|\.git/.test(p))).toEqual([]);
});

test("many changes arrive together", async () => {
  const root = tempDir();
  const { calls } = await open(root);
  for (let i = 0; i < 1_100; i++) writeFileSync(path.join(root, `f${i}`), "");
  await waitFor(() => calls.length > 0);
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(calls.length).toBeLessThan(6);
  expect(calls.flat()).toContain("");
});

test.runIf(process.platform === "linux")("keeps working at the limit", async () => {
  const root = tempDir({ "a/b/c/x": "", "top": "" });
  const { watcher, seen } = await open(root, { maxDirs: 2 });
  expect(watcher.limited).toBe(true);
  writeFileSync(path.join(root, "top"), "x");
  await seen("top");
  watcher.touch("a/b/c/x"); // Khula's own changes are reported all the same.
  await seen("a/b/c/x");
});
