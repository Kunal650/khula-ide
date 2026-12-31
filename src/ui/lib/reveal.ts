/**
 * Finds characters that could hide something from the person reading a command
 * or a change: spaces, tabs, line ends, bidi controls, zero-width characters and
 * the rest of Unicode's invisible ones. Pure, so it can be tested without a DOM.
 */

export type Segment =
  /** "cr" is the first half of a Windows line end. */
  | { kind: "text" | "space" | "tab" | "cr" | "newline"; text: string }
  /** `label` is what to show in place of a character that has no safe look of its own. */
  | { kind: "hidden"; text: string; label: string };

const NAMES: Record<number, string> = {
  0x00: "NUL", 0x07: "BEL", 0x08: "BACKSPACE", 0x0b: "VT", 0x0c: "FF", 0x0d: "CR", 0x1b: "ESC",
  0x7f: "DEL", 0x85: "NEL", 0xa0: "NBSP", 0xad: "SOFT HYPHEN", 0x34f: "CGJ", 0x61c: "ALM",
  0x115f: "HANGUL FILLER", 0x1160: "HANGUL FILLER", 0x180e: "MVS",
  0x200b: "ZERO WIDTH SPACE", 0x200c: "ZWNJ", 0x200d: "ZWJ", 0x200e: "LRM", 0x200f: "RLM",
  0x2028: "LINE SEP", 0x2029: "PARA SEP", 0x202a: "LRE", 0x202b: "RLE", 0x202c: "PDF",
  0x202d: "LRO", 0x202e: "RLO", 0x202f: "NNBSP", 0x2060: "WORD JOINER", 0x2066: "LRI",
  0x2067: "RLI", 0x2068: "FSI", 0x2069: "PDI", 0x2800: "BRAILLE BLANK", 0x3000: "WIDE SPACE",
  0x3164: "HANGUL FILLER", 0xfeff: "BOM", 0xffa0: "HANGUL FILLER",
};

// Controls, format characters, separators, private use, lone surrogates,
// unassigned, and everything a renderer is allowed to draw as nothing.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zs}\p{Zl}\p{Zp}\p{Co}\p{Cs}\p{Cn}\p{Default_Ignorable_Code_Point}\u2800]/u;
const TOKEN = /( +)|(\t+)|(\n)|(\r(?=\n|$))|([\p{Cc}\p{Cf}\p{Zs}\p{Zl}\p{Zp}\p{Co}\p{Cs}\p{Cn}\p{Default_Ignorable_Code_Point}\u2800])/gu;

export function describe(char: string): string {
  const code = char.codePointAt(0) ?? 0;
  const hex = `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
  // Tag characters mirror ASCII and can smuggle whole sentences: show the letter.
  if (code >= 0xe0020 && code <= 0xe007e) return `${hex} TAG "${String.fromCharCode(code - 0xe0000)}"`;
  const name = NAMES[code];
  return name ? `${hex} ${name}` : hex;
}

export function segments(text: string): Segment[] {
  const out: Segment[] = [];
  let at = 0;
  for (const match of text.matchAll(TOKEN)) {
    if (match.index > at) out.push({ kind: "text", text: text.slice(at, match.index) });
    at = match.index + match[0].length;
    if (match[1]) out.push({ kind: "space", text: match[0] });
    else if (match[2]) out.push({ kind: "tab", text: match[0] });
    else if (match[3]) out.push({ kind: "newline", text: match[0] });
    else if (match[4]) out.push({ kind: "cr", text: match[0] });
    else out.push({ kind: "hidden", text: match[0], label: describe(match[0]) });
  }
  if (at < text.length) out.push({ kind: "text", text: text.slice(at) });
  return out;
}

/**
 * Like segments, for names and prose: characters that belong in ordinary
 * writing (emoji joiners, joiners inside words, wide spaces) are left alone.
 */
export function proseSegments(text: string): Segment[] {
  let at = 0;
  return segments(text).map((part): Segment => {
    const before = text.slice(Math.max(0, at - 3), at);
    at += part.text.length;
    if (part.kind !== "hidden") return part;
    const char = part.text;
    const joiner = char === "\u200c" || char === "\u200d";
    const ordinary = /\p{Zs}/u.test(char)
      || (char === "\ufe0f" && /\p{Emoji}$/u.test(before))
      || (char === "\u200d" && /[\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f]$/u.test(before) && /^\p{Extended_Pictographic}/u.test(text.slice(at, at + 2)))
      || (joiner && /[^\x00-\x7f]$/.test(before) && /[\p{L}\p{M}]$/u.test(before) && /^[\p{L}\p{M}]/u.test(text.slice(at, at + 2)));
    return ordinary ? { kind: "text", text: char } : part;
  });
}

export interface Concerns {
  /** Names of invisible characters, without repeats. */
  hidden: string[];
  /** Visible characters outside ASCII, which may imitate ordinary letters. */
  lookalikes: string[];
}

export function concerns(text: string): Concerns {
  const hidden = new Set<string>();
  const lookalikes = new Set<string>();
  for (const char of text.replace(/\r(?=\n|$)/g, "")) {
    if (char === " " || char === "\t" || char === "\n") continue;
    if (HIDDEN.test(char)) hidden.add(describe(char));
    else if (/[^\x00-\x7f]/.test(char)) lookalikes.add(char);
  }
  return { hidden: [...hidden], lookalikes: [...lookalikes] };
}
