/** The parts of Monaco's own TypeScript support that language-local.ts uses. They have no types. */
declare module "monaco-editor/languages/features/typescript/tsMode.js" {
  import type { languages, typescript, Uri } from "monaco-editor";

  type Worker = (...uris: Uri[]) => Promise<typescript.TypeScriptWorker>;
  export class LibFiles { constructor(worker: Worker); }
  export const SuggestAdapter: new (worker: Worker) => languages.CompletionItemProvider;
  export const SignatureHelpAdapter: new (worker: Worker) => languages.SignatureHelpProvider;
  export const QuickInfoAdapter: new (worker: Worker) => languages.HoverProvider;
  export const DefinitionAdapter: new (files: LibFiles, worker: Worker) => languages.DefinitionProvider;
  export const ReferenceAdapter: new (files: LibFiles, worker: Worker) => languages.ReferenceProvider;
  export const RenameAdapter: new (files: LibFiles, worker: Worker) => languages.RenameProvider;
}
