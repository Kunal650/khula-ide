/** A tiny project with one bug, for a first try that cannot harm anything. */
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { errnoOf } from "./workspace/errors.ts";

export const SAMPLE_FILES: Readonly<Record<string, string>> = {
  "README.md": `# Basket

A small sample project from Khula. It has one bug, so that you can watch the
agent find it, fix it and show you each step.

- \`basket.mjs\` adds up what is in a shopping basket.
- \`basket.test.mjs\` checks it. With Node.js installed: \`node --test\`

You can delete this folder at any time.
`,
  "basket.mjs": `/** What the whole basket costs. Each item has a name, a price and a quantity. */
export function total(items) {
  let sum = 0;
  for (const item of items) {
    sum += item.price;
  }
  return sum;
}

export function count(items) {
  return items.reduce((sum, item) => sum + item.quantity, 0);
}
`,
  "basket.test.mjs": `import assert from "node:assert/strict";
import { test } from "node:test";
import { count, total } from "./basket.mjs";

const items = [
  { name: "Tea", price: 4, quantity: 2 },
  { name: "Cup", price: 7, quantity: 1 },
];

test("counts every piece", () => assert.equal(count(items), 3));
test("adds up the whole basket", () => assert.equal(total(items), 15));
`,
};

/** `created` is false when the folder already had something in it, which is then left as it is. */
export async function makeSample(folder = path.join(homedir(), "Khula sample")): Promise<{ root: string; created: boolean }> {
  // Fails when a link or a file has that name, instead of following it.
  try {
    await mkdir(folder);
  } catch (error) {
    if (errnoOf(error) !== "EEXIST") throw error;
    if ((await readdir(folder)).length > 0) return { root: folder, created: false };
  }
  for (const [name, content] of Object.entries(SAMPLE_FILES)) await writeFile(path.join(folder, name), content, { flag: "wx" });
  return { root: folder, created: true };
}
