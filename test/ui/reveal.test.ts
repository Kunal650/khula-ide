import { describe as group, expect, test } from "vitest";
import { concerns, describe, proseSegments, segments } from "../../src/ui/lib/reveal.ts";

group("segments", () => {
  test("keeps every character", () => {
    const text = "a  b\t\tc\n\u202ed\u200b e\u00a0\r\n\u{e0041}f";
    expect(segments(text).map((s) => s.text).join("")).toBe(text);
  });
  test("marks bidi, zero-width, control and tag characters as hidden", () => {
    for (const char of ["\u202e", "\u2066", "\u200b", "\u200d", "\u00ad", "\u001b", "\r", "\u00a0", "\u3164", "\u2800", "\ufe0f", "\ufeff", "\u{e0041}", "\u{e0100}", "\ue000", "\ud800"]) {
      expect(segments(`a${char}b`).map((s) => s.kind), describe(char)).toEqual(["text", "hidden", "text"]);
    }
  });
  test("leaves ordinary text of any script alone", () => {
    expect(segments("żółć 日本語 עברית")).toHaveLength(5);
    expect(segments("日本語")).toEqual([{ kind: "text", text: "日本語" }]);
  });
});

test("Windows line ends are not a concern, a lone carriage return is", () => {
  expect(segments("a\r\nb\r").map((s) => s.kind)).toEqual(["text", "cr", "newline", "text", "cr"]);
  expect(concerns("a\r\nb\r").hidden).toEqual([]);
  expect(concerns("safe\rrm").hidden).toEqual(["U+000D CR"]);
});

test("prose keeps emoji, joined scripts and wide spaces, but not smuggled characters", () => {
  const hidden = (text: string) => proseSegments(text).some((s) => s.kind === "hidden");
  for (const text of ["\u26a0\ufe0f ok", "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}", "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645", "10\u00a0km"]) expect(hidden(text), text).toBe(false);
  for (const text of ["a\u200db", "a\u200bb", "x\u202ey", "a\ufe0f", "\u{e0041}"]) expect(hidden(text), text).toBe(true);
});

test("describe names the character", () => {
  expect(describe("\u202e")).toBe("U+202E RLO");
  expect(describe("\u{e0041}")).toBe('U+E0041 TAG "A"');
  expect(describe("\ue000")).toBe("U+E000");
});

test("concerns lists hidden characters and lookalikes once", () => {
  expect(concerns("npm test\n\t--x")).toEqual({ hidden: [], lookalikes: [] });
  expect(concerns("сurl \u200b\u200b с")).toEqual({ hidden: ["U+200B ZERO WIDTH SPACE"], lookalikes: ["с"] });
});
