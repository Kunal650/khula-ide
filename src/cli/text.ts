/** Text for the terminal. Whatever comes from a model, a file or a server may hold codes that a terminal obeys. */
import { concerns, proseSegments, segments, type Segment } from "../shared/reveal.ts";

const plain = (part: Segment): string => (part.kind === "hidden" ? `\u2039${part.label}\u203a` : part.kind === "cr" ? "" : part.text);

/** For names, titles and prose: every character that does something instead of showing something is named. */
export const shown = (text: string): string => proseSegments(text).map(plain).join("");

/** For what the person approves: also marks spaces at the end of a line, and carriage returns. */
export function exact(text: string): string {
  const parts = segments(text);
  return parts.map((part, i) => {
    const next = parts[i + 1];
    if (part.kind === "space" && (!next || next.kind === "newline" || next.kind === "cr")) return "\u00b7".repeat(part.text.length);
    if (part.kind === "cr") return "\u2039CR\u203a";
    return plain(part);
  }).join("");
}

export const oneLine = (text: string, max = 160): string => {
  const line = shown(text.replace(/\s+/g, " ").trim());
  return line.length > max ? `${line.slice(0, max - 1)}\u2026` : line;
};

/** Says in words what the reader could miss in the text. */
export function warnings(text: string): string[] {
  const { hidden, lookalikes } = concerns(text);
  return [
    ...(hidden.length > 0 ? [`Careful: it contains characters that are normally invisible: ${hidden.slice(0, 8).join(", ")}${hidden.length > 8 ? ` and ${hidden.length - 8} more` : ""}.`] : []),
    ...(lookalikes.length > 0 ? [`Careful: it contains characters outside plain English text, which can imitate ordinary letters: ${lookalikes.slice(0, 24).join(" ")}`] : []),
  ];
}
