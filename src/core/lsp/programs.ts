import fs from "node:fs";
import module, { createRequire } from "node:module";
import path from "node:path";
import url from "node:url";
import type { LanguageServerConfig, LanguageServerId } from "../../shared/protocol.ts";

export interface Program {
  command: string;
  args: string[];
  /** Added to the environment of this program only. */
  env?: Record<string, string>;
  /** Set up by the person. It may be a script that starts others. */
  own?: boolean;
}

const require = createRequire(import.meta.url);

/**
 * In the desktop app the packages are inside app.asar, which only Electron itself
 * can read. Programs are unpacked next to it.
 */
export function unpacked(file: string): string {
  return file.replace(/([\\/])app\.asar(?=[\\/])/, "$1app.asar.unpacked");
}

/** Outside app.asar, so that a package finds real files when it looks around. */
const packageDir = (name: string): string => unpacked(path.dirname(require.resolve(`${name}/package.json`)));

/** TypeScript 7 is a native program; its own package knows which file is for this system. */
async function typescript(): Promise<Program> {
  const helper = path.join(packageDir("typescript"), "lib", "getExePath.js");
  const { default: getExePath } = await import(/* @vite-ignore */ url.pathToFileURL(helper).href) as
    { default: (modules: object) => string };
  return { command: getExePath({ fs, module, path, url }), args: ["--lsp", "--stdio"] };
}

/** Pyright is JavaScript, so it runs in the runtime that Khula itself runs in. */
function python(): Program {
  return {
    command: process.execPath,
    args: [path.join(packageDir("pyright"), "langserver.index.js"), "--stdio"],
    ...(process.versions.electron && { env: { ELECTRON_RUN_AS_NODE: "1" } }),
  };
}

export async function findProgram(id: LanguageServerId, own?: LanguageServerConfig): Promise<Program> {
  if (own) return { command: own.command, args: own.args, own: true };
  return id === "typescript" ? typescript() : python();
}

/** The project's own virtual environment, where its packages are installed. */
function projectPython(root: string): string | undefined {
  const inside = process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"];
  return [".venv", "venv"].map((name) => path.join(root, name, ...inside)).find((file) => fs.existsSync(file));
}

/** Answers a server's question about its settings. Null means its default. */
export function settingsFor(section: unknown, root: string): unknown {
  if (section === "js/ts") {
    // By default TypeScript quietly downloads type packages from the npm registry.
    return { tsserver: { automaticTypeAcquisition: { enabled: false } } };
  }
  if (section === "python") {
    const pythonPath = projectPython(root);
    return pythonPath ? { pythonPath } : null;
  }
  return null;
}
