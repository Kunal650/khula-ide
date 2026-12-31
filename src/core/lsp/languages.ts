import path from "node:path";
import type { LanguageServerId } from "../../shared/protocol.ts";

export interface Language {
  server: LanguageServerId;
  /** The LSP name of the language. */
  id: string;
}

const typescript = (id: string): Language => ({ server: "typescript", id });
const python: Language = { server: "python", id: "python" };

const BY_EXTENSION: Record<string, Language> = {
  ".ts": typescript("typescript"), ".mts": typescript("typescript"), ".cts": typescript("typescript"),
  ".tsx": typescript("typescriptreact"),
  ".js": typescript("javascript"), ".mjs": typescript("javascript"), ".cjs": typescript("javascript"),
  ".jsx": typescript("javascriptreact"),
  ".py": python, ".pyi": python, ".pyw": python,
};

/** The language server of a file, or null when there is none for it. */
export function languageOf(file: string): Language | null {
  const extension = path.posix.extname(file).toLowerCase();
  return Object.hasOwn(BY_EXTENSION, extension) ? BY_EXTENSION[extension]! : null;
}
