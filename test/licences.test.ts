import { expect, test } from "vitest";
// @ts-expect-error A script without types.
import { isFine } from "../scripts/licences.mjs";

test("which licences a library may have", () => {
  for (const fine of ["MIT", "(MIT)", "MIT AND ISC", "MPL-2.0 OR Apache-2.0", "(MPL-2.0 OR Apache-2.0)", "GPL-3.0 AND MIT OR ISC"]) expect(isFine(fine), fine).toBe(true);
  for (const not of [
    undefined, null, {}, "", "GPL-3.0", "MIT AND GPL-3.0", "GPL-3.0 AND MIT", "MIT WITH GPL-3.0", "(MIT) AND (GPL-3.0)",
    "(MIT OR GPL-3.0) AND GPL-3.0", "MIT-like", "SEE LICENSE IN LICENSE", "UNLICENSED",
  ]) expect(isFine(not), String(not)).toBe(false);
});
