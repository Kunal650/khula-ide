import { realpath } from "node:fs/promises";
import path from "node:path";
import { applyPatch, structuredPatch } from "diff";
import type { Workspace } from "../interfaces.ts";
import { CoreError, type DiffHunk } from "../../shared/protocol.ts";

export function diffHunks(before: string, after: string): DiffHunk[] {
  const patch = structuredPatch("a", "b", before, after, "", "", { context: 3 });
  return patch.hunks.map((hunk, index) => ({ index, ...hunk }));
}

/** The text with only some of the hunks applied. */
export function applyHunks(before: string, hunks: DiffHunk[], accepted: ReadonlySet<number>): string {
  const chosen = hunks.filter((hunk) => accepted.has(hunk.index));
  if (chosen.length === 0) return before;
  const result = applyPatch(
    before,
    {
      oldFileName: "a", newFileName: "b", oldHeader: "", newHeader: "",
      hunks: chosen.map(({ index: _, ...hunk }) => hunk),
    },
    { autoConvertLineEndings: false },
  );
  if (result === false) throw new CoreError("failed", "The chosen changes could not be applied.");
  return result;
}

export function hunkText(hunk: DiffHunk): string {
  return `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@\n${hunk.lines.join("\n")}`;
}

/** Replaces one exact occurrence; throws a message for the model otherwise. */
export function replaceOnce(content: string, oldText: string, newText: string): string {
  let from = oldText;
  let to = newText;
  if (from === "") throw new CoreError("bad-request", "old_text is empty. Use write_file to create a file.");
  let at = content.indexOf(from);
  if (at < 0 && content.includes("\r\n") && !from.includes("\r")) {
    // The file has Windows line endings and the model wrote plain ones.
    from = from.replaceAll("\n", "\r\n");
    to = to.replaceAll(/\r?\n/g, "\r\n");
    at = content.indexOf(from);
  }
  if (at < 0) {
    throw new CoreError("not-found", "old_text was not found. It must match the file exactly, including spaces. Read the file again.");
  }
  if (content.indexOf(from, at + 1) >= 0) {
    throw new CoreError("bad-request", "old_text occurs more than once. Include more surrounding lines so that it is unique.");
  }
  return content.slice(0, at) + to + content.slice(at + from.length);
}

const PROTECTED = new Set([".git", ".khula"]);

/** Some file systems treat these spellings as the same folder. */
function isProtectedName(name: string): boolean {
  const plain = name
    .normalize("NFKC")
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, "")
    .replace(/:.*$/, "")
    .replace(/[. ]+$/, "")
    .toLowerCase();
  return PROTECTED.has(plain) || /^(git|khula)~\d+$/.test(plain);
}

function assertUnprotected(relative: string): void {
  if (relative.split(/[\\/]/).some(isProtectedName)) {
    throw new CoreError("bad-request", "The agent may not change anything inside .git or .khula.");
  }
}

/** Checks a path the agent wants to change and returns its project form. */
export async function resolveForWrite(
  workspace: Workspace, input: string,
): Promise<{ relative: string; absolute: string }> {
  assertUnprotected(input);
  const target = await workspace.resolve(input);
  if (target.relative === "" || target.relative === ".") {
    throw new CoreError("bad-request", "This is the project folder, not a file.");
  }
  assertUnprotected(target.relative);
  // A link inside the project may point into .git: look at the real location.
  const root = await realpath(workspace.root);
  assertUnprotected(path.relative(root, await realTarget(target.absolute)));
  return target;
}

/** realpath for a file that may not exist yet. */
async function realTarget(absolute: string): Promise<string> {
  try {
    return await realpath(absolute);
  } catch {
    const parent = path.dirname(absolute);
    return parent === absolute ? absolute : path.join(await realTarget(parent), path.basename(absolute));
  }
}
