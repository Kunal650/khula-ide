/** Connects the language servers to Monaco: completion, hover, navigation and markers. */
import * as monaco from "monaco-editor";
import type { Diagnostic, LanguageServerId, Location, Range, TextEdit } from "../../shared/protocol.ts";
import { toast } from "../parts/toast.ts";
import { filesChanged, projectSwitched, store } from "../state.ts";
import { ask, languages, SERVER_OF } from "./language.ts";
import { rpc } from "./rpc.ts";

type Model = monaco.editor.ITextModel;

const SCHEME = "khula";
export const modelUri = (path: string, scheme = SCHEME): monaco.Uri => monaco.Uri.from({ scheme, path: `/${path}` });
const pathOf = (uri: monaco.Uri): string => uri.path.slice(1);

const toRange = ({ start, end }: Range): monaco.IRange =>
  ({ startLineNumber: start.line, startColumn: start.column, endLineNumber: end.line, endColumn: end.column });
const toPosition = ({ lineNumber, column }: monaco.IPosition): { line: number; column: number } => ({ line: lineNumber, column });
const toEdit = ({ range, newText }: TextEdit): monaco.editor.ISingleEditOperation => ({ range: toRange(range), text: newText });

/**
 * Text of a server comes from the project and its packages. Monaco escapes HTML and
 * refuses command links in it, but loads images, which would tell their server that
 * someone looks. A word joiner after "!" ends that, and nobody sees it.
 */
const toMarkdown = (value: string): monaco.IMarkdownString =>
  ({ value: value.replaceAll("![", "!\u2060["), isTrusted: false, supportHtml: false });

// -------------------------------------------------------------- completion

/** In the order of LSP, from 1. */
const KINDS = ([
  "Text", "Method", "Function", "Constructor", "Field", "Variable", "Class", "Interface", "Module", "Property", "Unit", "Value", "Enum",
  "Keyword", "Snippet", "Color", "File", "Reference", "Folder", "EnumMember", "Constant", "Struct", "Event", "Operator", "TypeParameter",
] as const).map((name) => monaco.languages.CompletionItemKind[name]);

const TRIGGERS: Record<LanguageServerId, string[]> = {
  typescript: [".", "\"", "'", "`", "/", "@", "<", "#"],
  python: [".", "[", "\"", "'"],
};
/** Of the others only the core knows which count. It says at once that there is nothing for the rest. */
const ANY_TRIGGER = [".", ":", ">", "<", "\"", "'", "/", "@", "#", "$", "\\"];

const completion = (server: LanguageServerId): monaco.languages.CompletionItemProvider => ({
  triggerCharacters: TRIGGERS[server] ?? ANY_TRIGGER,
  async provideCompletionItems(model, position, context) {
    const trigger = context.triggerKind === monaco.languages.CompletionTriggerKind.TriggerCharacter ? context.triggerCharacter : undefined;
    const answer = await ask("lsp.completion", model, { position: toPosition(position), ...(trigger && { trigger }) });
    if (!answer || model.isDisposed()) return undefined;
    const word = model.getWordUntilPosition(position);
    const around = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, position.column);
    return {
      incomplete: answer.incomplete,
      suggestions: answer.items.map((item) => ({
        label: item.label,
        kind: KINDS[item.kind - 1] ?? monaco.languages.CompletionItemKind.Text,
        insertText: item.insertText,
        range: item.range ? toRange(item.range) : around,
        ...(item.isSnippet && { insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet }),
        ...(item.detail && { detail: item.detail }),
        ...(item.documentation && { documentation: toMarkdown(item.documentation) }),
        ...(item.sortText && { sortText: item.sortText }),
        ...(item.filterText && { filterText: item.filterText }),
        ...(item.additionalEdits && { additionalTextEdits: item.additionalEdits.map(toEdit) }),
      })),
    };
  },
});

// ------------------------------------------------- hover, signature, places

const hover: monaco.languages.HoverProvider = {
  async provideHover(model, position) {
    const answer = await ask("lsp.hover", model, { position: toPosition(position) });
    return answer && { contents: [toMarkdown(answer.markdown)], ...(answer.range && { range: toRange(answer.range) }) };
  },
};

const signature: monaco.languages.SignatureHelpProvider = {
  signatureHelpTriggerCharacters: ["(", ",", "<"],
  signatureHelpRetriggerCharacters: [")"],
  async provideSignatureHelp(model, position) {
    const answer = await ask("lsp.signature", model, { position: toPosition(position) });
    if (!answer) return undefined;
    const signatures = answer.signatures.map(({ documentation, ...rest }) =>
      ({ ...rest, ...(documentation && { documentation: toMarkdown(documentation) }) }));
    return { value: { ...answer, signatures }, dispose() {} };
  },
};

const definition: monaco.languages.DefinitionProvider = {
  async provideDefinition(model, position) {
    return places(await ask("lsp.definition", model, { position: toPosition(position) }));
  },
};

const references: monaco.languages.ReferenceProvider = {
  async provideReferences(model, position) {
    return places(await ask("lsp.references", model, { position: toPosition(position) }));
  },
};

// ------------------------------------------------ texts of files not open

/** Monaco shows places only in files that it has the text of. */
const MAX_FILES = 200;
const MAX_LOADED = 400;
/** Loaded for looking at only, the oldest first. Tabs have their own models. */
const loaded = new Map<string, Model>();

async function places(found: Location[] | undefined): Promise<monaco.languages.Location[] | undefined> {
  if (!found) return undefined;
  const paths = [...new Set(found.map((place) => place.path))];
  if (paths.length > MAX_FILES) toast(`Showing only the first ${MAX_FILES} of ${paths.length} files.`);
  await Promise.all(paths.slice(0, MAX_FILES).map(loadText));
  return found.flatMap(({ path, range }) => {
    const uri = modelUri(path);
    return monaco.editor.getModel(uri) ? [{ uri, range: toRange(range) }] : [];
  });
}

/** Reads the file through the core, which says no to anything outside the project. */
async function loadText(path: string): Promise<void> {
  const uri = modelUri(path);
  if (monaco.editor.getModel(uri)) return;
  const file = await rpc.call("fs.read", { path }).catch(() => null);
  if (!file || monaco.editor.getModel(uri)) return;
  const model = monaco.editor.createModel(file.content, undefined, uri);
  loaded.set(path, model);
  // A tab that opens the file disposes this one and makes its own.
  model.onWillDispose(() => { if (loaded.get(path) === model) loaded.delete(path); });
  for (const old of loaded.values()) {
    if (loaded.size <= MAX_LOADED) break;
    if (!old.isAttachedToEditor()) old.dispose();
  }
}

projectSwitched.on(() => { for (const model of [...loaded.values()]) model.dispose(); });
filesChanged.on((changed) => {
  for (const [path, model] of [...loaded]) {
    if (!changed.some((other) => other === "" || other === "." || path === other || path.startsWith(`${other}/`))) continue;
    if (!model.isAttachedToEditor()) model.dispose();
    else void rpc.call("fs.read", { path }).then((file) => { if (!model.isDisposed()) model.setValue(file.content); }, () => {});
  }
});

// ----------------------------------------------------------------- markers

const OWNER = "language-server";
const SEVERITY = {
  error: monaco.MarkerSeverity.Error, warning: monaco.MarkerSeverity.Warning,
  info: monaco.MarkerSeverity.Info, hint: monaco.MarkerSeverity.Hint,
};
const marked = new WeakMap<Model, Diagnostic[] | undefined>();

function mark(model: Model): void {
  if (model.uri.scheme !== SCHEME) return;
  const items = languages.state.diagnostics.get(pathOf(model.uri));
  if (marked.get(model) === items) return;
  marked.set(model, items);
  monaco.editor.setModelMarkers(model, OWNER, (items ?? []).map((item) => ({
    ...toRange(item.range),
    severity: SEVERITY[item.severity],
    message: item.message,
    ...(item.source && { source: item.source }),
    ...(item.code && { code: item.code }),
  })));
}
monaco.editor.onDidCreateModel(mark);
languages.watch((s) => [s.diagnostics], () => monaco.editor.getModels().forEach(mark));

// ------------------------------------------------------------------- start

monaco.languages.register({ id: "python", extensions: [".pyi"] });
const register = (selector: monaco.languages.LanguageSelector, server: LanguageServerId): monaco.IDisposable[] => [
  monaco.languages.registerCompletionItemProvider(selector, completion(server)),
  monaco.languages.registerHoverProvider(selector, hover),
  monaco.languages.registerSignatureHelpProvider(selector, signature),
  monaco.languages.registerDefinitionProvider(selector, definition),
  monaco.languages.registerReferenceProvider(selector, references),
];
for (const [language, server] of Object.entries(SERVER_OF)) register(language, server);

let own: monaco.IDisposable[] = [];
let ownNow = "[]";
store.watch((s) => [s.settings], (settings) => {
  const servers = settings?.languageServers ?? [];
  if (JSON.stringify(servers) === ownNow) return;
  ownNow = JSON.stringify(servers);
  for (const provider of own) provider.dispose();
  own = servers.flatMap(({ name, extensions }) => register(extensions.map((one) => ({ scheme: SCHEME, pattern: `**/*${one}` })), name));
});

/** Places in other files open the way every file does. */
export function openPlacesWith(open: (path: string, place?: { line: number; column: number }) => Promise<void>): void {
  monaco.editor.registerEditorOpener({
    async openCodeEditor(_source, resource, at) {
      if (resource.scheme !== SCHEME) return false;
      const place = at && ("lineNumber" in at ? { line: at.lineNumber, column: at.column } : { line: at.startLineNumber, column: at.startColumn });
      await open(pathOf(resource), place);
      return true;
    },
  });
}
