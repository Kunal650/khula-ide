import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REMOVED = new Set(["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]);

/** In the installed app, the folder with the program "khula". */
const BIN = fileURLToPath(new URL("../../../bin", import.meta.url));

/** For terminals, where the person can then type "khula run". Last in the path, so that it hides nothing. */
export function terminalEnv(): NodeJS.ProcessEnv {
  const env = childEnv();
  if (!process.versions.electron || !existsSync(BIN)) return env;
  const name = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  return { ...env, [name]: [env[name], BIN].filter(Boolean).join(path.delimiter) };
}

/**
 * Environment for terminals, Git and agent commands. The provider keys and
 * everything of Khula's own stay out. The server token is never in an
 * environment variable to begin with.
 */
export function childEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    // Windows treats names as case-insensitive.
    const upper = name.toUpperCase();
    if (!REMOVED.has(upper) && !upper.startsWith("KHULA_")) env[name] = value;
  }
  return env;
}
