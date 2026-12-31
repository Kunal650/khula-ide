/** Ours is Apache-2.0. Anything else than these needs a person to look at it first. */
const FINE = new Set(["MIT", "ISC", "BSD-2-Clause", "BSD-3-Clause", "0BSD", "Apache-2.0", "BlueOak-1.0.0", "Unlicense", "CC0-1.0", "Python-2.0"]);

/**
 * Reads what a package.json says, such as "MIT" or "(MPL-2.0 OR Apache-2.0)". With OR we may choose,
 * so one fine licence is enough; with AND all of them count. What is nested or odd is not fine.
 */
export function isFine(licence) {
  if (typeof licence !== "string") return false;
  const text = licence.trim().replace(/^\(([^()]*)\)$/, "$1");
  return text.split(/ OR /).some((choice) => choice.split(/ AND /).every((one) => FINE.has(one.trim())));
}

export function mustBeFine(name, licence) {
  if (!isFine(licence)) throw new Error(`${name} has the licence "${licence}". See FINE in scripts/licences.mjs.`);
}
