/** Other coding agents, in Settings: programs that speak the Agent Client Protocol. */
import type { OutsideAgentConfig, OutsideAgentInfo } from "../../shared/protocol.ts";
import { fill, h, uid } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { rpc } from "../lib/rpc.ts";
import { label } from "../lib/visible.ts";
import { announce } from "../parts/announce.ts";
import { confirmDanger } from "../parts/dialog.ts";
import { store } from "../state.ts";
import { field, outcome, secretRows } from "./form.ts";

interface Preset extends OutsideAgentConfig {
  /** What the person should know before it runs. */
  about: string;
}

/** npx downloads them from npm at the first start. */
const PRESETS: Preset[] = [
  { name: "Gemini CLI", command: "npx", args: ["-y", "@google/gemini-cli", "--acp"], env: {}, secretNames: ["GEMINI_API_KEY"],
    about: "By Google, open source. It needs Node.js, and a Gemini key as the value below. To sign in with a Google account instead, remove the secret." },
  { name: "Claude Code", command: "npx", args: ["-y", "@agentclientprotocol/claude-agent-acp"], env: {}, secretNames: [],
    about: "By Anthropic, not open source; the adapter that connects it is. It needs Node.js, and uses the account you signed in to with Claude Code. For a key, add the secret ANTHROPIC_API_KEY." },
  { name: "Codex", command: "npx", args: ["-y", "@agentclientprotocol/codex-acp"], env: {}, secretNames: [],
    about: "By OpenAI, open source. It needs Node.js, and uses the account you signed in to with Codex. For a key, add the secret OPENAI_API_KEY." },
  { name: "opencode", command: "npx", args: ["-y", "opencode-ai", "acp"], env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { edit: "ask", bash: "ask", webfetch: "ask" } }) }, secretNames: [],
    about: "Open source, works with many models. It needs Node.js. Set up its model first by running \u201copencode auth login\u201d in a terminal. The variable below makes it ask before it edits or runs anything, which it does not do otherwise." },
];

let unwatch: (() => void) | null = null;

export function closeOutsideSection(): void {
  unwatch?.();
  unwatch = null;
}

const lines = (text: string): string[] => text.split(/\r?\n/).filter((line) => line.trim());

export function outsideSection(): HTMLElement {
  const own = (): OutsideAgentInfo[] => store.state.settings?.outsideAgents ?? [];
  const list = h("ul", { class: "mcp-list" });
  const place = h("div");
  const status = outcome();

  const draw = (): void => {
    const focused = list.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset["key"] : undefined;
    fill(list, own().map((info) => {
      const { config, missingSecrets } = info;
      const act = (text: string, onclick: () => void): HTMLElement =>
        h("button", { type: "button", class: "button button-small", "aria-label": `${text} ${config.name}`, "data-key": `${config.name} ${text}`, onclick }, text);
      return h("li", { class: "mcp-server outside-agent" },
        h("div", { class: "mcp-head" }, h("strong", null, label(config.name))),
        h("code", { class: "path" }, label([config.command, ...config.args].join(" "))),
        missingSecrets.length ? h("p", { class: "problem" }, "Enter the value of ", label(missingSecrets.join(", ")), " again.") : null,
        h("div", { class: "row" }, act("Edit", () => openForm(config, info)),
          act("Remove", async () => {
            const sure = await confirmDanger(`Remove ${config.name}?`, [h("p", null, "Its settings and secret values are deleted here, and it stops if it is at work. Your conversations with it stay, but cannot go on.")], "Remove agent");
            if (sure && await status.run(async () => store.set({ settings: await rpc.call("settings.removeAgent", { name: config.name }) }), `${config.name} was removed.`)) {
              if (store.state.draftAgent === config.name) store.set({ draftAgent: null });
              add.querySelector("button")?.focus();
            }
          })));
    }));
    fill(add, ...PRESETS.filter(({ name }) => !own().some(({ config }) => config.name === name))
      .map((preset) => h("button", { type: "button", class: "button button-small", onclick: () => openForm(preset, null, preset.about) }, preset.name)),
    h("button", { type: "button", class: "button button-small", onclick: () => openForm(null, null) }, "Another agent"));
    if (focused) [...list.querySelectorAll<HTMLElement>("[data-key]")].find((element) => element.dataset["key"] === focused)?.focus({ preventScroll: true });
  };

  const openForm = (from: OutsideAgentConfig | null, info: OutsideAgentInfo | null, about = ""): void => {
    const text = { type: "text", autocomplete: "off", spellcheck: "false" };
    const name = h("input", { ...text, value: from?.name ?? "", required: true, maxlength: 32, readonly: info !== null });
    const command = h("input", { ...text, value: from?.command ?? "", required: true, placeholder: "npx" });
    const args = h("textarea", { rows: 3, spellcheck: "false", value: from?.args.join("\n") ?? "" });
    const env = h("textarea", { rows: 2, spellcheck: "false", value: Object.entries(from?.env ?? {}).map(([key, value]) => `${key}=${value}`).join("\n") });
    const target = (): Pick<OutsideAgentConfig, "command" | "args" | "env"> => ({
      command: command.value.trim(), args: lines(args.value),
      env: Object.fromEntries(lines(env.value).map((line) => { const at = line.indexOf("="); return at < 0 ? [line.trim(), ""] : [line.slice(0, at).trim(), line.slice(at + 1)]; })),
    });
    const original = JSON.stringify(target());
    const isMoved = (): boolean => info !== null && JSON.stringify(target()) !== original;
    const rows = secretRows(from?.secretNames ?? [], info?.missingSecrets ?? from?.secretNames ?? [], isMoved, () => sync());
    const movedNote = h("p", { class: "card-warning", role: "status", hidden: true }, icon("warn"),
      h("span", null, "You changed what this agent is, so its saved secret values will not be used for it. Enter them again."));
    const sync = (): void => {
      movedNote.hidden = !(isMoved() && rows.hasValues());
      rows.sync();
    };
    for (const input of [command, args, env]) input.addEventListener("input", sync);
    sync();
    const close = (): void => {
      fill(place);
      add.hidden = false;
      (info && list.querySelector<HTMLElement>(`[data-key="${CSS.escape(`${info.config.name} Edit`)}"]`) || add.querySelector("button"))?.focus();
    };
    const persisted = store.state.settings?.keysPersisted ?? false;
    const secretsId = uid("secrets");
    const form = h("form", { class: "mcp-form", onsubmit: (event) => {
      event.preventDefault();
      const { secrets, secretNames } = rows.read();
      void status.run(async () => {
        if (!info && own().some(({ config }) => config.name === name.value.trim())) throw new Error("There is already an agent with this name.");
        if (secretNames.includes("")) throw new Error("Give each secret a name.");
        store.set({ settings: await rpc.call("settings.saveAgent", { config: { name: name.value.trim(), ...target(), secretNames }, secrets }) });
      }, "Saved. Pick it in the menu with the models, next to where you write.").then((ok) => {
        if (!ok) return;
        close();
        announce("Agent saved.");
      });
    } },
      h("h4", null, info ? `Change ${info.config.name}` : "New agent"),
      about ? h("p", { class: "hint-text" }, about) : null,
      field("Name", name, info ? "To use another name, add a new agent." : undefined),
      field("Program", command, "Its name if it is on your PATH, or its full path. npx, which comes with Node.js, downloads an agent from npm and runs it."),
      field("Arguments, one per line", args, "They must start the agent in its ACP mode: see its documentation."),
      field("Variables, one NAME=value per line", env, "Settings that the agent reads from its environment. They are saved as plain text, so put keys under secrets."),
      h("div", { class: "field", role: "group", "aria-labelledby": secretsId },
        h("span", { class: "field-title", id: secretsId }, "Secrets"),
        h("p", { class: "hint-text" }, `Given to the agent as environment variables, such as GEMINI_API_KEY. ${persisted
          ? "Values are encrypted with a key that your system\u2019s keychain keeps."
          : "Values are kept in memory only: you enter them again after Khula stops."} They are never shown again. Khula does not pass on the keys of its own models.`),
        rows.list, movedNote, h("div", null, rows.add)),
      h("div", { class: "row" }, h("button", { type: "submit", class: "button button-primary" }, "Save agent"),
        h("button", { type: "button", class: "button", onclick: close }, "Cancel")));
    add.hidden = true;
    fill(place, form);
    form.querySelector<HTMLElement>("input:not([readonly])")?.focus();
    form.scrollIntoView({ block: "nearest" });
  };

  const add = h("div", { class: "row", role: "group", "aria-label": "Add another agent" });
  closeOutsideSection();
  unwatch = store.watch((s) => [s.settings], draw);
  const id = uid("outside");
  return h("section", { class: "settings-section", "aria-labelledby": id },
    h("h3", { id }, "Other agents"),
    h("p", null, "Khula has its own agent. You can also work here with another one that speaks the Agent Client Protocol (ACP). It uses its own model and account. It runs only while a trusted folder is open; a folder cannot add one."),
    h("div", { class: "card-warning" }, icon("warn"), h("p", null, "Another agent is a program that runs with your rights. Khula\u2019s rules, diffs and undo cover only what the agent asks Khula for. Whether it asks depends on the agent and its settings.")),
    list, place, add, status.element);
}
