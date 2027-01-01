// Builds the program that runs commands in the sandbox on Windows, with the compiler that is part of Windows.
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function buildWindowsSandbox(target) {
  mkdirSync(path.dirname(target), { recursive: true });
  const compiler = path.join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const source = fileURLToPath(new URL("../src/core/sandbox/windows.cs", import.meta.url));
  try {
    execFileSync(compiler, ["/nologo", "/optimize+", "/target:exe", `/out:${target}`, source], { stdio: "pipe" });
  } catch (error) {
    throw new Error(`The sandbox for Windows was not built.\n${error.stdout ?? ""}${error.message}`);
  }
}
