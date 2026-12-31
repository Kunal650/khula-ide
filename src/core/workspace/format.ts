/** Formats text with the formatter that the project itself brings. Only for trusted projects: it is a program. */
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { CoreError } from "../../shared/protocol.ts";

const TIMEOUT_MS = 15_000;
const MAX_OUTPUT = 20 * 1024 * 1024;

interface Formatter {
  name: string;
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

const PRETTIER = /\.([cm]?[jt]sx?|json[c5]?|css|scss|less|html?|vue|mdx?|ya?ml|graphql|gql|hbs)$/i;
const BIOME = /\.([cm]?[jt]sx?|jsonc?|css|graphql|gql)$/i;
const PYTHON = /\.pyi?$/i;

/** From the folder of the file up to the project's. */
function* foldersOf(root: string, file: string): Generator<string> {
  for (let dir = path.posix.dirname(file); ; dir = path.posix.dirname(dir)) {
    yield path.join(root, dir);
    if (dir === "." || dir === "/") return;
  }
}

/** A program in JavaScript, run by the Node.js or Electron that Khula runs in. */
function script(name: string, packageDir: string, bin: string, args: string[]): Formatter | null {
  try {
    const manifest = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8")) as { bin?: string | Record<string, string> };
    const entry = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.[bin];
    if (typeof entry !== "string") return null;
    return {
      name, command: process.execPath, args: [path.join(packageDir, entry), ...args],
      ...(process.versions.electron && { env: { ELECTRON_RUN_AS_NODE: "1" } }),
    };
  } catch {
    return null;
  }
}

export function findFormatter(root: string, file: string): Formatter | null {
  const shown = path.join(root, file);
  for (const dir of foldersOf(root, file)) {
    if (BIOME.test(file) && ["biome.json", "biome.jsonc"].some((name) => existsSync(path.join(dir, name)))) {
      for (const above of foldersOf(root, file)) {
        const found = script("Biome", path.join(above, "node_modules", "@biomejs", "biome"), "biome", ["format", `--stdin-file-path=${shown}`]);
        if (found) return found;
      }
    }
    if (PRETTIER.test(file)) {
      const found = script("Prettier", path.join(dir, "node_modules", "prettier"), "prettier", ["--stdin-filepath", shown]);
      if (found) return found;
    }
    if (PYTHON.test(file)) {
      for (const [name, program, args] of [
        ["Ruff", "ruff", ["format", "--stdin-filename", shown, "-"]],
        ["Black", "black", ["--quiet", "--stdin-filename", shown, "-"]],
      ] as const) {
        for (const venv of [".venv", "venv"]) {
          const command = process.platform === "win32" ? path.join(dir, venv, "Scripts", `${program}.exe`) : path.join(dir, venv, "bin", program);
          if (existsSync(command)) return { name, command, args: [...args] };
        }
      }
    }
  }
  return null;
}

/** Null when the project has no formatter for this file. */
export async function formatWithProject(
  root: string, file: string, content: string, childEnv: () => NodeJS.ProcessEnv,
): Promise<{ content: string; by: string } | null> {
  const formatter = findFormatter(root, file);
  if (!formatter) return null;
  const { name, command, args, env } = formatter;
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      cwd: root, env: { ...childEnv(), NO_COLOR: "1", FORCE_COLOR: "0", ...env }, timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT, encoding: "utf8", windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error) {
        const why = error.killed ? "It took too long." : stderr.trim().split("\n").slice(0, 3).join(" ").slice(0, 400) || "It gave no reason.";
        return reject(new CoreError("failed", `${name} could not format ${file}. ${why}`));
      }
      // Nothing at all for a file with text would be a formatter that failed quietly.
      if (stdout === "" && content.trim() !== "") return reject(new CoreError("failed", `${name} returned an empty text for ${file}, so nothing was changed.`));
      resolve({ content: stdout, by: name });
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(content);
  });
}
