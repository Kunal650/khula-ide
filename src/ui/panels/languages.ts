/** Language servers that the person adds, in Settings. */
import type { LanguageServerConfig } from "../../shared/protocol.ts";
import { fill, h, uid } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { languages } from "../lib/language.ts";
import { rpc } from "../lib/rpc.ts";
import { label } from "../lib/visible.ts";
import { announce } from "../parts/announce.ts";
import { store } from "../state.ts";
import { field, outcome } from "./form.ts";

/** Known to work without settings of their own. */
const PRESETS: LanguageServerConfig[] = [
  { name: "Go", extensions: [".go"], command: "gopls", args: [] },
  { name: "Rust", extensions: [".rs"], command: "rust-analyzer", args: [] },
  { name: "C and C++", extensions: [".c", ".h", ".cc", ".cpp", ".cxx", ".hh", ".hpp"], command: "clangd", args: [] },
];
const STATES = { off: "Not started", starting: "Starting\u2026", ready: "Running", failed: "Not running" };

/** Ends when Settings closes. */
let unwatch: (() => void) | null = null;

export function closeLanguagesSection(): void {
  unwatch?.();
  unwatch = null;
}

export function languagesSection(): HTMLElement {
  const own = (): LanguageServerConfig[] => store.state.settings?.languageServers ?? [];
  const list = h("ul", { class: "mcp-list" });
  const place = h("div");
  const status = outcome();
  const save = (next: LanguageServerConfig[], done: string): Promise<boolean> =>
    status.run(async () => store.set({ settings: await rpc.call("settings.setLanguageServers", next) }), done);

  const draw = (): void => {
    const focused = list.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset["key"] : undefined;
    fill(list, own().map((config) => {
      const now = languages.state.servers[config.name];
      const act = (text: string, onclick: () => void): HTMLElement =>
        h("button", { type: "button", class: "button button-small", "aria-label": `${text} ${config.name}`, "data-key": `${config.name} ${text}`, onclick }, text);
      return h("li", { class: "mcp-server language" },
        h("div", { class: "mcp-head" }, h("strong", null, label(config.name)), h("span", { class: "mcp-state" }, STATES[now?.state ?? "off"])),
        h("code", { class: "path" }, label([config.command, ...config.args].join(" "))),
        h("p", { class: "hint-text" }, label(config.extensions.join(", "))),
        now?.message ? h("p", { class: now.state === "failed" ? "problem" : "hint-text" }, label(now.message)) : null,
        h("div", { class: "row" }, act("Edit", () => openForm(config, true)),
          act("Remove", () => void save(own().filter((other) => other.name !== config.name), `${config.name} was removed.`).then(() => add.querySelector("button")?.focus()))));
    }));
    fill(add, ...PRESETS.filter((preset) => !own().some((other) => other.extensions.some((one) => preset.extensions.includes(one))))
      .map((preset) => h("button", { type: "button", class: "button button-small", onclick: () => openForm(preset, false) }, preset.name)),
    h("button", { type: "button", class: "button button-small", onclick: () => openForm(null, false) }, "Another language"));
    if (focused) [...list.querySelectorAll<HTMLElement>("[data-key]")].find((element) => element.dataset["key"] === focused)?.focus({ preventScroll: true });
  };

  const openForm = (from: LanguageServerConfig | null, existing: boolean): void => {
    const text = { type: "text", autocomplete: "off", spellcheck: "false" };
    const name = h("input", { ...text, value: from?.name ?? "", required: true, maxlength: 32 });
    const extensions = h("input", { ...text, value: from?.extensions.join(" ") ?? "", required: true, placeholder: ".go" });
    const command = h("input", { ...text, value: from?.command ?? "", required: true, placeholder: "gopls" });
    const args = h("textarea", { rows: 2, spellcheck: "false", value: from?.args.join("\n") ?? "" });
    const close = (): void => {
      fill(place);
      add.hidden = false;
      add.querySelector("button")?.focus();
    };
    const form = h("form", { class: "mcp-form", onsubmit: (event) => {
      event.preventDefault();
      const next: LanguageServerConfig = {
        name: name.value.trim(),
        extensions: [...new Set(extensions.value.toLowerCase().split(/[\s,]+/).filter(Boolean).map((one) => `.${one.replace(/^\*?\.?/, "")}`))],
        command: command.value.trim(),
        args: args.value.split(/\r?\n/).filter((line) => line.trim()),
      };
      const all = existing ? own().map((other) => (other.name === from?.name ? next : other)) : [...own(), next];
      void save(all, "Saved. It starts when you open such a file in a trusted folder.").then((ok) => {
        if (!ok) return;
        close();
        announce("Language server saved.");
      });
    } },
      h("h4", null, existing ? `Change ${name.value}` : "New language server"),
      field("Language", name), field("File endings", extensions, "With spaces between them."),
      field("Program", command, "Its name if it is on your PATH, or its full path. Khula does not install it."),
      field("Arguments, one per line", args, "Many need --stdio. It must speak the Language Server Protocol on its standard input and output."),
      h("div", { class: "row" }, h("button", { type: "submit", class: "button button-primary" }, "Save language server"),
        h("button", { type: "button", class: "button", onclick: close }, "Cancel")));
    add.hidden = true;
    fill(place, form);
    name.focus();
    form.scrollIntoView({ block: "nearest" });
  };

  const add = h("div", { class: "row", role: "group", "aria-label": "Add a language server" });
  closeLanguagesSection();
  const stops = [languages.watch((s) => [s.servers], draw), store.watch((s) => [s.settings], draw)];
  unwatch = () => { for (const stop of stops) stop(); };
  const id = uid("languages");
  return h("section", { class: "settings-section", "aria-labelledby": id },
    h("h3", { id }, "Languages"),
    h("p", null, "TypeScript, JavaScript and Python work without anything else. For another language, install its language server and add it here: then you get errors, completion and \u201cgo to definition\u201d for it, and the agent sees the errors too."),
    h("div", { class: "card-warning" }, icon("warn"), h("p", null, "A language server is a program that runs with your rights, in trusted folders only. Some also run build scripts of the project.")),
    list, place, add, status.element);
}
