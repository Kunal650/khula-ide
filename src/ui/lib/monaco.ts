/** Monaco set-up. Imported only when an editor is first needed, because it is large. */
import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker.js?worker";
import CssWorker from "monaco-editor/language/css/css.worker.js?worker";
import HtmlWorker from "monaco-editor/language/html/html.worker.js?worker";
import JsonWorker from "monaco-editor/language/json/json.worker.js?worker";
import TsWorker from "monaco-editor/language/typescript/ts.worker.js?worker";
import { color, theme, themeChanged } from "../parts/theme.ts";
import "./language-local.ts";
import { preferences, preferencesChanged } from "./preferences.ts";

const WORKERS: Record<string, new () => Worker> = {
  css: CssWorker, scss: CssWorker, less: CssWorker,
  html: HtmlWorker, handlebars: HtmlWorker, razor: HtmlWorker,
  json: JsonWorker,
  typescript: TsWorker, javascript: TsWorker,
};

self.MonacoEnvironment = {
  getWorker: (_id, name) => new (WORKERS[name] ?? EditorWorker)(),
};

// Links inside files are untrusted: open web addresses outside Khula, ignore the rest.
monaco.editor.registerLinkOpener({
  open(uri) {
    if (uri.scheme === "https" || uri.scheme === "http") window.open(uri.toString(true), "_blank", "noopener,noreferrer");
    return true;
  },
});

function applyTheme(): void {
  const hex = (name: string): string => color(name).replace("#", "");
  monaco.editor.defineTheme("khula", {
    base: theme() === "dark" ? "vs-dark" : "vs",
    inherit: true,
    rules: [
      { token: "comment", foreground: hex("code-comment"), fontStyle: "italic" },
      { token: "keyword", foreground: hex("code-keyword") },
      { token: "string", foreground: hex("code-string") },
      { token: "number", foreground: hex("code-number") },
      { token: "regexp", foreground: hex("code-number") },
      { token: "type", foreground: hex("code-type") },
      { token: "tag", foreground: hex("code-keyword") },
      { token: "attribute.name", foreground: hex("code-type") },
      { token: "attribute.value", foreground: hex("code-string") },
    ],
    colors: {
      "editor.background": color("paper"),
      "editor.foreground": color("ink"),
      "editorLineNumber.foreground": color("ink-3"),
      "editorLineNumber.activeForeground": color("ink"),
      "editor.lineHighlightBackground": color("line-active"),
      "editor.lineHighlightBorder": "#00000000",
      "editorCursor.foreground": color("accent"),
      "editorGutter.background": color("paper"),
      "editorWidget.background": color("raised"),
      "editorWidget.border": color("line"),
      "focusBorder": color("accent"),
      "editorSuggestWidget.selectedBackground": color("accent-soft"),
      "editorSuggestWidget.selectedForeground": color("ink"),
      "editorSuggestWidget.highlightForeground": color("accent"),
      "editorSuggestWidget.focusHighlightForeground": color("accent"),
      "list.activeSelectionBackground": color("accent-soft"),
      "list.activeSelectionForeground": color("ink"),
      "list.inactiveSelectionBackground": color("accent-soft"),
      "list.hoverBackground": color("line-active"),
      "list.highlightForeground": color("accent"),
      "peekView.border": color("accent"),
      "peekViewEditor.background": color("paper"),
      "peekViewEditorGutter.background": color("paper"),
      "peekViewResult.background": color("raised"),
      "peekViewResult.selectionBackground": color("accent-soft"),
      "peekViewResult.selectionForeground": color("ink"),
      "peekViewTitle.background": color("raised"),
      "minimap.background": color("paper"),
      "scrollbarSlider.background": `${color("ink-3")}40`,
      "diffEditor.insertedTextBackground": `${color("added")}30`,
      "diffEditor.removedTextBackground": `${color("removed")}30`,
      "diffEditor.insertedLineBackground": `${color("added")}18`,
      "diffEditor.removedLineBackground": `${color("removed")}18`,
      "editorOverviewRuler.border": "#00000000",
    },
  });
  monaco.editor.setTheme("khula");
}
applyTheme();
themeChanged.on(applyTheme);

/** The part of the options that the person sets. */
export const personalOptions = (): monaco.editor.IEditorOptions => {
  const { fontSize, wrap } = preferences();
  return { fontSize, lineHeight: Math.round(fontSize * 1.6), wordWrap: wrap ? "on" : "off" };
};

/** A file that is indented keeps its way; the tab width is for the others, and for how wide a tab looks. */
const indent = (model: monaco.editor.ITextModel): void => {
  const { tabWidth } = preferences();
  model.detectIndentation(true, tabWidth);
  if (!model.getOptions().insertSpaces) model.updateOptions({ tabSize: tabWidth });
};
monaco.editor.onDidCreateModel(indent);
preferencesChanged.on(() => monaco.editor.getModels().forEach(indent));

export const editorOptions: monaco.editor.IStandaloneEditorConstructionOptions = {
  theme: "khula",
  automaticLayout: true,
  fontFamily: "ui-monospace, 'Cascadia Code', 'SF Mono', Menlo, Consolas, 'DejaVu Sans Mono', monospace",
  minimap: { enabled: false },
  padding: { top: 12, bottom: 12 },
  scrollBeyondLastLine: false,
  smoothScrolling: false,
  fixedOverflowWidgets: true,
  // Project text is untrusted: draw what would otherwise hide in it.
  renderControlCharacters: true,
  unicodeHighlight: {
    invisibleCharacters: true, ambiguousCharacters: true,
    includeComments: true, includeStrings: true, nonBasicASCII: false,
  },
  ariaLabel: "Editor",
};

export const diffOptions: monaco.editor.IStandaloneDiffEditorConstructionOptions = {
  ...editorOptions,
  readOnly: true,
  originalEditable: false,
  renderWhitespace: "all",
  // Whitespace-only changes count, and must not be hidden.
  ignoreTrimWhitespace: false,
  useInlineViewWhenSpaceIsLimited: true,
  renderSideBySideInlineBreakpoint: 700,
  hideUnchangedRegions: { enabled: true },
  ariaLabel: "Changes",
};

export { modelUri, openPlacesWith } from "./language-providers.ts";
export { monaco };
