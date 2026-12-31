import path from "node:path";
import type { LanguageServerConfig, LanguageServerId } from "../../shared/protocol.ts";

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

export const BUILT_IN_EXTENSIONS: ReadonlySet<string> = new Set(Object.keys(BY_EXTENSION));

/** LSP names that are not simply the file ending. */
const LSP_NAMES: Record<string, string> = {
  ".rs": "rust", ".h": "c", ".cc": "cpp", ".cxx": "cpp", ".hpp": "cpp", ".hh": "cpp", ".hxx": "cpp", ".cs": "csharp", ".rb": "ruby",
  ".kt": "kotlin", ".kts": "kotlin", ".sh": "shellscript", ".bash": "shellscript", ".yml": "yaml", ".md": "markdown", ".ex": "elixir",
  ".exs": "elixir", ".hs": "haskell", ".ml": "ocaml", ".pl": "perl", ".fs": "fsharp", ".m": "objective-c", ".jl": "julia", ".htm": "html",
  ".tf": "terraform", ".erl": "erlang", ".clj": "clojure", ".sc": "scala", ".ps1": "powershell",
};

/** The language server of a file, or null when there is none for it. */
export function languageOf(file: string, own: readonly LanguageServerConfig[] = []): Language | null {
  const extension = path.posix.extname(file).toLowerCase();
  if (Object.hasOwn(BY_EXTENSION, extension)) return BY_EXTENSION[extension]!;
  const server = own.find(({ extensions }) => extensions.includes(extension));
  return server ? { server: server.name, id: LSP_NAMES[extension] ?? extension.slice(1) } : null;
}
