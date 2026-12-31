/**
 * Monaco's own TypeScript support. It knows only the open files, but it runs in the
 * window and so works in restricted mode. It steps back where a language server is
 * in charge, or every answer would come twice.
 */
import * as monaco from "monaco-editor";
import {
  DefinitionAdapter, LibFiles, QuickInfoAdapter, ReferenceAdapter, RenameAdapter, SignatureHelpAdapter, SuggestAdapter,
} from "monaco-editor/languages/features/typescript/tsMode.js";
import { store } from "../state.ts";
import { isServed, languages } from "./language.ts";

const { typescript } = monaco;
const BOTH = [typescript.typescriptDefaults, typescript.javascriptDefaults];

for (const defaults of BOTH) {
  defaults.setCompilerOptions({
    target: typescript.ScriptTarget.ESNext,
    module: typescript.ModuleKind.ESNext,
    jsx: typescript.JsxEmit.Preserve,
    allowJs: true,
    allowNonTsExtensions: true,
  });
  // Monaco reads this only once, so it has the parts that stay in any case.
  // They look at one file and do not need to know the others.
  defaults.setModeConfiguration({
    documentSymbols: true, documentHighlights: true, documentRangeFormattingEdits: true, onTypeFormattingEdits: true, diagnostics: true,
  });
}

/** The others, switched on and off here. */
function register(language: "typescript" | "javascript"): monaco.IDisposable[] {
  const worker = async (...uris: monaco.Uri[]): Promise<monaco.typescript.TypeScriptWorker> =>
    (await (language === "typescript" ? typescript.getTypeScriptWorker() : typescript.getJavaScriptWorker()))(...uris);
  const files = new LibFiles(worker);
  return [
    monaco.languages.registerCompletionItemProvider(language, new SuggestAdapter(worker)),
    monaco.languages.registerSignatureHelpProvider(language, new SignatureHelpAdapter(worker)),
    monaco.languages.registerHoverProvider(language, new QuickInfoAdapter(worker)),
    monaco.languages.registerDefinitionProvider(language, new DefinitionAdapter(files, worker)),
    monaco.languages.registerReferenceProvider(language, new ReferenceAdapter(files, worker)),
    monaco.languages.registerRenameProvider(language, new RenameAdapter(files, worker)),
  ];
}

let active: monaco.IDisposable[] = [];
let served: boolean | undefined;

function choose(): void {
  const now = isServed("typescript");
  if (now === served) return;
  served = now;
  for (const provider of active) provider.dispose();
  active = now ? [] : [...register("typescript"), ...register("javascript")];
  // Only open files are loaded, so "cannot find module" would be wrong on every import.
  for (const defaults of BOTH) defaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: now });
}
store.watch((s) => [s.project], choose);
languages.watch((s) => [s.servers], choose);
