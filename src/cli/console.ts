/** The keyboard, where the program was not given it. */
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { isatty, ReadStream } from "node:tty";

/** Input that somebody chose: a pipe or a file. It is never replaced by the keyboard. */
export function isRedirected(fd: number): boolean {
  try {
    const stat = fstatSync(fd);
    return stat.isFIFO() || stat.isFile() || stat.isSocket();
  } catch { return false; }
}

/**
 * Windows gives a program with a window, as Khula.exe is, no keyboard when it is started in a console, although
 * it can write there. Null if there is no console, or if the input is redirected.
 */
export function keyboard(): NodeJS.ReadStream | null {
  if (process.stdin.isTTY) return process.stdin;
  if (process.platform !== "win32" || !process.versions.electron || isRedirected(0)) return null;
  for (const name of ["\\\\.\\CONIN$", "CONIN$"]) {
    try {
      const fd = openSync(name, constants.O_RDWR);
      if (isatty(fd)) return new ReadStream(fd) as unknown as NodeJS.ReadStream;
      closeSync(fd); // An ordinary file with this name.
    } catch { /* No console under this name. */ }
  }
  return null;
}
