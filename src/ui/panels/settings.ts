/** Model, key, rules, trust and looks. */
import type { ModelConfig, ProviderId, Settings } from "../../shared/protocol.ts";
import { setTrust } from "../app.ts";
import { fill, h, uid } from "../lib/dom.ts";
import type { Child } from "../lib/dom.ts";
import { errorText, rpc } from "../lib/rpc.ts";
import { label } from "../lib/visible.ts";
import { openDialog } from "../parts/dialog.ts";
import { setTheme, themeChoice } from "../parts/theme.ts";
import type { ThemeChoice } from "../parts/theme.ts";
import { announce } from "../parts/announce.ts";
import { store } from "../state.ts";

const SUGGESTED = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"];
const PRESETS = [
  { name: "Ollama", url: "http://localhost:11434/v1" },
  { name: "LM Studio", url: "http://localhost:1234/v1" },
];

function field(text: string, control: HTMLElement, hint?: Child): HTMLElement {
  control.id ||= uid("field");
  const hintId = uid("hint");
  if (hint) control.setAttribute("aria-describedby", hintId);
  return h("div", { class: "field" }, h("label", { for: control.id }, text), control, hint ? h("p", { class: "hint-text", id: hintId }, hint) : null);
}

/** A line under a form that says how saving went. */
function outcome(): { element: HTMLElement; run: (action: () => Promise<unknown>, done: string) => Promise<boolean> } {
  const element = h("p", { class: "outcome" });
  return {
    element,
    run: async (action, done) => {
      element.className = "outcome";
      element.textContent = "Saving\u2026";
      try {
        await action();
        element.textContent = done;
        announce(done);
        return true;
      } catch (error) {
        element.classList.add("failed");
        element.textContent = errorText(error);
        announce(errorText(error));
        return false;
      }
    },
  };
}

function modelSection(settings: Settings, providerChanged: (provider: ProviderId) => void): HTMLElement {
  const { model } = settings;
  const listId = uid("models");
  const provider = h("select", null,
    h("option", { value: "anthropic", selected: model.provider === "anthropic" }, "Anthropic"),
    h("option", { value: "openai-compatible", selected: model.provider === "openai-compatible" }, "OpenAI-compatible or local server"));
  const name = h("input", { type: "text", value: model.model, list: listId, autocomplete: "off", spellcheck: "false", required: true });
  const suggestions = h("datalist", { id: listId }, SUGGESTED.map((value) => h("option", { value })));
  const url = h("input", { type: "url", value: model.baseUrl ?? "", placeholder: "http://localhost:11434/v1", autocomplete: "off", spellcheck: "false" });
  const limit = h("input", { type: "number", min: 1000, step: 1000, value: model.contextLimit ?? "", placeholder: "Automatic" });
  const status = outcome();
  const urlField = field("Server address", url, h("span", { class: "presets" }, "Local servers: ",
    PRESETS.map((preset) => h("button", { type: "button", class: "chip", onclick: () => { url.value = preset.url; } }, preset.name))));
  const chips = h("p", { class: "presets" }, SUGGESTED.map((value) =>
    h("button", { type: "button", class: "chip", onclick: () => { name.value = value; } }, value)));
  const sync = (): void => {
    const local = provider.value === "openai-compatible";
    urlField.hidden = !local;
    url.required = local;
    chips.hidden = local;
    if (local) name.removeAttribute("list"); else name.setAttribute("list", listId);
    providerChanged(provider.value as ProviderId);
  };
  provider.addEventListener("change", sync);
  sync();
  const save = (): void => {
    const next: ModelConfig = { provider: provider.value as ProviderId, model: name.value.trim() };
    if (next.provider === "openai-compatible" && url.value.trim()) next.baseUrl = url.value.trim();
    if (limit.valueAsNumber > 0) next.contextLimit = limit.valueAsNumber;
    void status.run(async () => store.set({ settings: await rpc.call("settings.setModel", next) }), "Model saved.");
  };
  return h("form", { class: "settings-section", onsubmit: (event) => { event.preventDefault(); save(); } },
    h("h3", null, "Model"), field("Provider", provider), field("Model name", name), chips, suggestions, urlField,
    field("Context limit in tokens", limit, "When a session grows past this, Khula summarises the older part."),
    h("div", { class: "row" }, h("button", { type: "submit", class: "button button-primary" }, "Save model"), status.element));
}

function keySection(): { element: HTMLElement; show: (provider: ProviderId) => void } {
  let provider: ProviderId = "anthropic";
  const input = h("input", { type: "password", autocomplete: "off", spellcheck: "false" });
  const state = h("p", { class: "key-state" });
  const remove = h("button", { type: "button", class: "button", onclick: () => void save("", "Key removed.") }, "Remove key");
  const status = outcome();
  const save = async (key: string, done: string): Promise<void> => {
    input.value = "";
    await status.run(async () => store.set({ settings: await rpc.call("settings.setKey", { provider, key }) }), done);
    draw();
  };
  const draw = (): void => {
    const { settings } = store.state;
    const has = settings?.hasKey[provider] ?? false;
    const who = provider === "anthropic" ? "Anthropic" : "this server";
    fill(state, has ? `A key for ${who} is set.` : provider === "anthropic" ? "No Anthropic key is set." : "No key is set. Most local servers do not need one.", " ",
      settings?.keysPersisted ? "Keys are kept in your system\u2019s keychain." : "Keys are kept in memory only and are gone when Khula stops.",
      " A saved key can be replaced or removed, but never shown again.");
    remove.hidden = !has;
  };
  const element = h("form", { class: "settings-section", onsubmit: (event) => {
    event.preventDefault();
    const key = input.value.trim();
    if (key) void save(key, "Key saved.");
  } },
    h("h3", null, "API key"), state, field("New key", input),
    h("div", { class: "row" }, h("button", { type: "submit", class: "button" }, "Save key"), remove, status.element));
  return { element, show: (next) => { provider = next; draw(); } };
}

function projectSection(): HTMLElement | null {
  const { project } = store.state;
  if (!project) return null;
  const lines = (text: string): string[] => [...new Set(text.split("\n").map((line) => line.trim()).filter(Boolean))];
  const allow = h("textarea", { rows: 4, spellcheck: "false", value: project.rules.allow.join("\n") });
  const deny = h("textarea", { rows: 4, spellcheck: "false", value: project.rules.deny.join("\n") });
  const rules = outcome();
  const trust = h("input", { type: "checkbox", id: uid("trust"), checked: project.trusted, onchange: async () => {
    trust.disabled = true;
    await setTrust(trust.checked);
    trust.checked = store.state.project?.trusted ?? false;
    trust.disabled = false;
  } });
  return h("section", { class: "settings-section" },
    h("h3", null, "This folder"), h("p", null, h("code", { class: "path" }, label(project.root))),
    h("div", { class: "check" }, trust, h("label", { for: trust.id }, "Trusted"),
      h("p", { class: "hint-text" }, "Off means restricted mode: no commands, terminal, Git or auto-edit.")),
    h("form", { onsubmit: (event) => {
      event.preventDefault();
      void rules.run(async () => {
        const next = await rpc.call("project.setRules", { allow: lines(allow.value), deny: lines(deny.value) });
        store.set({ project: next });
      }, "Rules saved.");
    } },
      h("p", { class: "hint-text" }, "Command rules, one per line. ", h("code", null, "npm test"), " matches exactly that; ", h("code", null, "npm run *"), " matches anything that starts with it. Deny wins over allow."),
      h("div", { class: "columns" }, field("Run without asking", allow), field("Never run", deny)),
      h("div", { class: "row" }, h("button", { type: "submit", class: "button" }, "Save rules"), rules.element)));
}

function looksSection(): HTMLElement {
  const select = h("select", { onchange: () => setTheme(select.value as ThemeChoice) },
    ([["system", "Same as the system"], ["light", "Light"], ["dark", "Dark"]] as const).map(([value, text]) =>
      h("option", { value, selected: themeChoice() === value }, text)));
  return h("section", { class: "settings-section" }, h("h3", null, "Appearance"), field("Theme", select));
}

export function openSettings(): void {
  const { settings } = store.state;
  if (!settings || document.querySelector(".settings")) return;
  const key = keySection();
  const model = modelSection(settings, key.show);
  openDialog({ title: "Settings", class: "settings", body: [model, key.element, projectSection(), looksSection()] });
}
