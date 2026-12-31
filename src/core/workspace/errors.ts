import { CoreError } from "../../shared/protocol.ts";

export function errnoOf(error: unknown): string | undefined {
  return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

/** Turns a file system error into one a person can read. */
export function fsError(error: unknown, shown: string): CoreError {
  if (error instanceof CoreError) return error;
  const name = shown || "the project folder";
  switch (errnoOf(error)) {
    case "ENOENT": return new CoreError("not-found", `${name} does not exist.`);
    case "EEXIST":
    case "ENOTEMPTY": return new CoreError("bad-request", `${name} already exists.`);
    case "EISDIR": return new CoreError("bad-request", `${name} is a folder.`);
    case "ENOTDIR": return new CoreError("bad-request", `Part of the path ${name} is a file, not a folder.`);
    case "EINVAL": return new CoreError("bad-request", `That is not possible for ${name}.`);
    case "ENAMETOOLONG": return new CoreError("bad-request", "The name is too long.");
    case "EACCES":
    case "EPERM":
    case "EROFS": return new CoreError("failed", `No permission for ${name}.`);
    case "ENOSPC": return new CoreError("failed", "The disk is full.");
    default: return new CoreError("failed", `File operation on ${name} failed (${errnoOf(error) ?? "unknown error"}).`);
  }
}
