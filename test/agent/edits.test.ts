import { expect, test } from "vitest";
import { applyHunks, diffHunks } from "../../src/core/agent/edits.ts";

/** Deterministic pseudo-random numbers, so that a failure can be repeated. */
function random(seed: number): (n: number) => number {
  let x = seed + 1;
  return (n) => {
    x = (x * 48271) % 2147483647;
    return x % n;
  };
}

/** Applies hunks by line number alone, to compare with the real thing. */
function byLineNumber(before: string, after: string, accepted: Set<number>): string {
  const lines = (s: string) => s.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const [old, now] = [lines(before), lines(after)];
  let out = "";
  let at = 0;
  for (const h of diffHunks(before, after)) {
    const oldStart = h.oldLines === 0 ? h.oldStart : h.oldStart - 1;
    const newStart = h.newLines === 0 ? h.newStart : h.newStart - 1;
    out += old.slice(at, oldStart).join("");
    out += (accepted.has(h.index) ? now.slice(newStart, newStart + h.newLines) : old.slice(oldStart, oldStart + h.oldLines)).join("");
    at = oldStart + h.oldLines;
  }
  return out + old.slice(at).join("");
}

test("any subset of hunks lands where it belongs, also among repeated lines", () => {
  let partial = 0;
  for (let seed = 0; seed < 400; seed++) {
    const next = random(seed);
    const eol = seed % 3 === 0 ? "\r\n" : "\n";
    // Few different lines, so that the same context occurs in many places.
    const old = Array.from({ length: 5 + next(60) }, () => ["{", "}", "", "x"][next(4)]!);
    const now = old.flatMap((line) => {
      const dice = next(14);
      return dice === 0 ? [] : dice === 1 ? [line, "new"] : dice === 2 ? ["changed"] : [line];
    });
    const before = old.join(eol) + (next(2) ? eol : "");
    const after = now.join(eol) + (next(2) ? eol : "");
    const hunks = diffHunks(before, after);
    expect(applyHunks(before, hunks, new Set(hunks.map((h) => h.index)))).toBe(after);
    expect(applyHunks(before, hunks, new Set())).toBe(before);
    const some = new Set(hunks.filter(() => next(2)).map((h) => h.index));
    if (some.size > 0 && some.size < hunks.length) partial++;
    expect(applyHunks(before, hunks, some), `seed ${seed}`).toBe(byLineNumber(before, after, some));
  }
  expect(partial).toBeGreaterThan(50);
});
