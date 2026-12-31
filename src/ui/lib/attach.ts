/** Reads a text file that the person attaches. */
import type { NewFile } from "../../shared/protocol.ts";

export const MAX_FILES = 6;
const MAX_CHARACTERS = 400_000;

export async function readTextFile(file: File): Promise<NewFile> {
  const name = file.name || "file.txt";
  // No text of this many bytes can be short enough.
  if (file.size > MAX_CHARACTERS * 4) throw new Error(`${name} is too large. At most ${MAX_CHARACTERS.toLocaleString("en")} characters can be attached.`);
  const bytes = new Uint8Array(await file.arrayBuffer().catch(() => { throw new Error(`${name} could not be read. A folder cannot be attached.`); }));
  let text: string;
  try {
    // UTF-16 has zero bytes too, and says at its start what it is.
    const wide = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : null;
    if (!wide && bytes.includes(0)) throw new Error("binary");
    text = new TextDecoder(wide ?? "utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${name} is not a text file. Khula can attach text and images. For a PDF or an Office file, copy its text into a message.`);
  }
  if (text.length > MAX_CHARACTERS) throw new Error(`${name} is too long. At most ${MAX_CHARACTERS.toLocaleString("en")} characters can be attached.`);
  return { name: name.slice(0, 300), text };
}

/** "3 lines", for people. */
export const lengthOf = ({ text }: NewFile): string => {
  const lines = text === "" ? 0 : text.replace(/\n$/, "").split("\n").length;
  return lines === 1 ? "1 line" : `${lines.toLocaleString("en")} lines`;
};
