/** Model, key, MCP servers, rules, trust and looks. */
import type { EditHook, ModelConfig, ProjectInfo, ProviderId, Settings } from "../../shared/protocol.ts";
import { sameModel, serverOf } from "../../shared/models.ts";
import { setTrust } from "../app.ts";
import { fill, h, uid } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { allowNotifications } from "../lib/notify.ts";
import { LIMITS, preferences, setPreference } from "../lib/preferences.ts";
import { rpc } from "../lib/rpc.ts";
import { label } from "../lib/visible.ts";
import { confirmDanger, openDialog } from "../parts/dialog.ts";
import { toastError } from "../parts/toast.ts";
import { setTheme, themeChoice } from "../parts/theme.ts";
import type { ThemeChoice } from "../parts/theme.ts";
import { store } from "../state.ts";
import { field, outcome } from "./form.ts";
import { placeOf } from "./models.ts";
import { wideText } from "./trust.ts";
import { updateSection } from "./updates.ts";
import { closeLanguagesSection, languagesSection } from "./languages.ts";
import { closeMcpSection, mcpSection } from "./mcp.ts";
import { closeOutsideSection, outsideSection } from "./outside.ts";
import { skillsSection } from "./skills.ts";

const SUGGESTED = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"];
const PRESETS = [
  { name: "Ollama", url: "http://localhost:11434/v1" },
  { name: "LM Studio", url: "http://localhost:1234/v1" },
  { name: "Gemini", url: "https://generativelanguage.googleapis.com/v1beta/openai" },
];

/** What the model form is about now. The key and the check are for the same server. */
type Server = Pick<ModelConfig, "provider" | "baseUrl">;

/** Asks the server whether the model works, and says so in plain words. */
function modelCheck(): { element: HTMLElement; run: (model: ModelConfig) => void } {
  const { element, run } = outcome("Checking with the server\u2026");
  element.classList.add("model-check");
  return {
    element,
    run: (model) => {
      let answer = "";
      void run(async () => {
        const check = await rpc.call("settings.checkModel", model);
        answer = check.message;
        if (check.result === "failed") throw new Error(answer);
      }, () => answer);
    },
  };
}

function modelSection(settings: Settings, serverChanged: (server: Server) => void, check: (model: ModelConfig) => void): { element: HTMLElement; checkSlot: HTMLElement } {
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
  const checkSlot = h("div");
  const server = (): Server => {
    const address = provider.value === "openai-compatible" ? url.value.trim() : "";
    return { provider: provider.value as ProviderId, ...(address ? { baseUrl: address } : {}) };
  };
  const urlField = field("Server address", url, h("span", { class: "presets" }, "Fill in the address of: ",
    PRESETS.map((preset) => h("button", { type: "button", class: "chip", onclick: () => { url.value = preset.url; forget(); } }, preset.name))));
  const chips = h("p", { class: "presets" }, SUGGESTED.map((value) =>
    h("button", { type: "button", class: "chip", onclick: () => { name.value = value; } }, value)));
  const models = h("div", { class: "model-list", role: "group", "aria-label": "Models of this server", hidden: true });
  let known: string[] = [];
  const drawModels = (typed: string): void => {
    const query = typed.trim().toLowerCase();
    const shown = known.filter((id) => id.toLowerCase().includes(query));
    fill(models, shown.length
      ? shown.map((id) => h("button", { type: "button", class: "chip", onclick: () => { name.value = id; } }, label(id)))
      : "No model of this server has that in its name.");
  };
  name.addEventListener("input", () => drawModels(name.value));
  const listing = outcome("Asking the server\u2026");
  const list = (): void => {
    void listing.run(async () => {
      known = await rpc.call("settings.models", server());
      models.hidden = known.length === 0;
      if (!known.length) throw new Error("The server did not name any model.");
      drawModels("");
    }, "Pick one, or type part of a name to shorten the list. Then save.");
  };
  const forget = (): void => {
    known = [];
    models.hidden = true;
    serverChanged(server());
  };
  url.addEventListener("input", forget);
  const sync = (): void => {
    const local = provider.value === "openai-compatible";
    urlField.hidden = !local;
    url.required = local;
    chips.hidden = local;
    if (local) name.removeAttribute("list"); else name.setAttribute("list", listId);
    forget();
  };
  provider.addEventListener("change", sync);
  sync();
  const show = (next: ModelConfig): void => {
    provider.value = next.provider;
    name.value = next.model;
    url.value = next.baseUrl ?? "";
    limit.value = next.contextLimit ? String(next.contextLimit) : "";
    sync();
  };

  const saved = h("div", { class: "saved-models" });
  const change = async (action: "settings.setModel" | "settings.forgetModel", of: ModelConfig): Promise<void> => {
    try { store.set({ settings: await rpc.call(action, of) }); } catch (error) { return toastError(error); }
    drawSaved();
    if (action === "settings.setModel") { show(of); check(of); }
    saved.querySelector<HTMLElement>("[aria-current]")?.focus();
  };
  const drawSaved = (): void => {
    const now = store.state.settings;
    saved.hidden = !now || now.savedModels.length < 2;
    if (!now || saved.hidden) return;
    fill(saved, h("h4", null, "Saved models"), h("ul", null, now.savedModels.map((other) => {
      const current = sameModel(other, now.model);
      return h("li", null,
        h("button", { type: "button", class: "saved-use", "aria-current": current ? "true" : null, onclick: () => void change("settings.setModel", other) },
          h("span", null, label(other.model)), h("small", null, label(placeOf(other))), current ? h("small", { class: "in-use" }, "In use") : null),
        current ? null : h("button", { type: "button", class: "icon-button", "aria-label": `Remove ${other.model} from the saved models`, title: "Remove", onclick: () => void change("settings.forgetModel", other) }, icon("close", 12)));
    })));
  };
  drawSaved();

  const save = (): void => {
    const next: ModelConfig = { ...server(), model: name.value.trim() };
    if (limit.valueAsNumber > 0) next.contextLimit = limit.valueAsNumber;
    void status.run(async () => store.set({ settings: await rpc.call("settings.setModel", next) }), "Model saved.").then((ok) => {
      drawSaved();
      if (ok) check(next);
    });
  };
  const element = h("form", { class: "settings-section", onsubmit: (event) => { event.preventDefault(); save(); } },
    h("h3", null, "Model"), saved, field("Provider", provider), field("Model name", name), chips, suggestions,
    h("div", { class: "row" }, h("button", { type: "button", class: "button", onclick: list }, "Show the server\u2019s models"), listing.element), models, urlField,
    field("Context limit in tokens", limit, "When a session grows past this, Khula summarises the older part."),
    h("div", { class: "row" }, h("button", { type: "submit", class: "button button-primary" }, "Save model"), status.element), checkSlot);
  return { element, checkSlot };
}

function keySection(saved: () => void): { element: HTMLElement; show: (server: Server) => void } {
  let server: Server = { provider: "anthropic" };
  const input = h("input", { type: "password", autocomplete: "off", spellcheck: "false" });
  const state = h("p", { class: "key-state" });
  const remove = h("button", { type: "button", class: "button", onclick: () => void save("", "Key removed.") }, "Remove key");
  const submit = h("button", { type: "submit", class: "button" }, "Save key");
  const status = outcome();
  const save = async (key: string, done: string): Promise<void> => {
    input.value = "";
    const ok = await status.run(async () => store.set({ settings: await rpc.call("settings.setKey", { ...server, key }) }), done);
    draw();
    if (ok) saved();
  };
  const draw = (): void => {
    const { settings } = store.state;
    const address = server.provider === "anthropic" || server.baseUrl ? serverOf(server) : null;
    const has = address !== null && (settings?.keyedServers.includes(address) ?? false);
    const where = server.provider === "anthropic" ? "Anthropic" : address;
    submit.disabled = where === null;
    fill(state, where === null ? "Enter the server address above first."
      : [has ? "A key for " : server.provider === "anthropic" ? "No key is set for " : "Most local servers need no key. None is set for ", label(where), has ? " is set." : ".", " Khula sends a key only to the server it was entered for."], " ",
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
    h("div", { class: "row" }, submit, remove, status.element));
  return { element, show: (next) => { server = next; draw(); } };
}

function projectSection(): HTMLElement | null {
  const { project } = store.state;
  if (!project) return null;
  const lines = (text: string): string[] => [...new Set(text.split("\n").map((line) => line.trim()).filter(Boolean))];
  const allow = h("textarea", { rows: 4, spellcheck: "false", value: project.rules.allow.join("\n") });
  const deny = h("textarea", { rows: 4, spellcheck: "false", value: project.rules.deny.join("\n") });
  const rules = outcome();
  const hooks = h("textarea", { rows: 3, spellcheck: "false", value: project.hooks.map(({ files, command }) => `${files}: ${command}`).join("\n"), placeholder: "*.ts, *.tsx: npx prettier --write {file}" });
  const hooksStatus = outcome();
  const readHooks = (): EditHook[] => lines(hooks.value).map((line) => {
    const [, files, command] = /^(.+?):\s+(.+)$/.exec(line) ?? [];
    if (!files || !command) throw new Error(`Write the files, a colon and a space, and then the command: ${line}`);
    return { files, command };
  });
  const trust = h("input", { type: "checkbox", id: uid("trust"), checked: project.trusted, onchange: async () => {
    trust.disabled = true;
    await setTrust(trust.checked);
    trust.checked = store.state.project?.trusted ?? false;
    trust.disabled = false;
  } });
  return h("section", { class: "settings-section" },
    h("h3", null, "This folder"), h("p", null, h("code", { class: "path" }, label(project.root))),
    h("div", { class: "check" }, trust, h("label", { for: trust.id }, "Trusted"),
      h("p", { class: "hint-text" }, "Off means restricted mode: no commands, terminal, Git, MCP servers or auto-edit."),
      project.tooWide ? h("p", { class: "hint-text" }, wideText(project), " A folder with a single project is safer.") : null),
    sandboxForm(project),
    h("form", { onsubmit: (event) => {
      event.preventDefault();
      void rules.run(async () => {
        const next = await rpc.call("project.setRules", { allow: lines(allow.value), deny: lines(deny.value) });
        store.set({ project: next });
      }, "Rules saved.");
    } },
      h("p", { class: "hint-text" }, "Rules, one per line. ", h("code", null, "npm test"), " matches exactly that; ", h("code", null, "npm run *"), " matches anything that starts with it. For MCP tools, write ", h("code", null, "mcp:server/tool"), " or ", h("code", null, "mcp:server/*"), " for all of a server\u2019s tools. For web pages, write ", h("code", null, "web:docs.example.com"), " or ", h("code", null, "web:*.example.com"), ". Deny wins over allow."),
      h("div", { class: "columns" }, field("Run without asking", allow), field("Never run", deny)),
      h("div", { class: "row" }, h("button", { type: "submit", class: "button" }, "Save rules"), rules.element)),
    h("form", { onsubmit: (event) => {
      event.preventDefault();
      void hooksStatus.run(async () => store.set({ project: await rpc.call("project.setHooks", readHooks()) }), "Commands saved.");
    } },
      field("Run after the agent edits a file, one per line", hooks, ["For example a formatter: ", h("code", null, "*.go: gofmt -w {file}"),
        ". The files are given as in .gitignore, and ", h("code", null, "{file}"), " is the full path. These run without asking, only in a trusted folder. Each is a program with its arguments: signs such as ", h("code", null, "&&"), " and ", h("code", null, "|"), " do nothing."]),
      h("div", { class: "row" }, h("button", { type: "submit", class: "button" }, "Save commands"), hooksStatus.element)));
}

function sandboxForm(project: ProjectInfo): HTMLElement {
  const on = h("input", { type: "checkbox", id: uid("sandbox"), checked: project.sandbox.on });
  const network = h("input", { type: "checkbox", id: uid("sandbox-network"), checked: project.sandbox.network });
  const status = outcome();
  const about = h("p", { class: "hint-text" }, "Looking at what this computer can do\u2026");
  const networkRow = h("div", { class: "check", hidden: true }, network, h("label", { for: network.id }, "Commands in the sandbox may use the network"),
    h("p", { class: "hint-text" }, "Needed for downloads such as ", h("code", null, "npm install"), ". Without it, the agent asks you to run those outside the sandbox."));
  void rpc.call("project.sandbox", {}).then((can) => {
    networkRow.hidden = !can.closesNetwork;
    about.textContent = `Commands of Khula\u2019s agent can then change only this folder and temporary files, and nothing in .git. ${
      can.closesNetwork ? "They have no network unless you allow it, and the usual places of keys and passwords are hidden from them." : "On Windows they can still read your files and use the network: closing those would need an administrator. Programs that lie in this folder start with low rights while this is on, also when you start them yourself. Khula undoes that when you turn this off."
    } You are asked about each command as before.${can.problem ? ` It cannot be used now: ${can.problem}` : ""}`;
    on.disabled = can.problem !== null && !on.checked;
  }, (error: unknown) => { about.textContent = `What this computer can do is not known: ${error instanceof Error ? error.message : String(error)}`; });
  return h("form", { onsubmit: (event) => {
    event.preventDefault();
    void status.run(async () => store.set({ project: await rpc.call("project.setSandbox", { on: on.checked, network: network.checked }) }), "Sandbox saved.");
  } },
    h("div", { class: "check" }, on, h("label", { for: on.id }, "Run the agent\u2019s commands in a sandbox"), about), networkRow,
    h("div", { class: "row" }, h("button", { type: "submit", class: "button" }, "Save sandbox"), status.element));
}

function limitsSection(): HTMLElement {
  const now = store.state.settings?.limits ?? { spendUsd: null, keepDays: null };
  const spend = h("input", { type: "number", min: 0.01, max: 100_000, step: "any", value: now.spendUsd ?? "", placeholder: "No limit" });
  const keep = h("input", { type: "number", min: 1, max: 3650, step: 1, value: now.keepDays ?? "", placeholder: "Keep all" });
  const status = outcome();
  const save = async (): Promise<void> => {
    const { limits } = store.state.settings ?? { limits: now };
    const next = { spendUsd: spend.value ? spend.valueAsNumber : null, keepDays: keep.value ? keep.valueAsNumber : null };
    let deleted = 0;
    if (next.keepDays !== null && (limits.keepDays === null || next.keepDays < limits.keepDays)) {
      try { deleted = (await rpc.call("settings.countOld", { days: next.keepDays })).count; } catch (error) { return toastError(error); }
      if (deleted && !(await confirmDanger(`Delete ${deleted === 1 ? "1 session" : `${deleted} sessions`} now?`, [
        h("p", null, `${deleted === 1 ? "It was" : "They were"} not used for ${next.keepDays} ${next.keepDays === 1 ? "day" : "days"} or more. The conversations and their activity logs, of all projects, cannot be brought back. Files of your projects stay as they are.`),
      ], "Delete and save"))) return;
    }
    await status.run(async () => store.set({ settings: await rpc.call("settings.setLimits", next) }), "Limits saved.");
  };
  return h("form", { class: "settings-section", onsubmit: (event) => { event.preventDefault(); void save(); } },
    h("h3", null, "Limits"),
    h("div", { class: "columns" },
      field("Ask me when a session has cost, in US dollars", spend, "By Khula\u2019s estimate, and only for models whose price it knows. One request can go past the limit."),
      field("Delete sessions not used for, in days", keep, "For all projects. Checked when Khula starts and twice a day.")),
    h("div", { class: "row" }, h("button", { type: "submit", class: "button" }, "Save limits"), status.element));
}

function looksSection(): HTMLElement {
  const select = h("select", { onchange: () => setTheme(select.value as ThemeChoice) },
    ([["system", "Same as the system"], ["light", "Light"], ["dark", "Dark"]] as const).map(([value, text]) =>
      h("option", { value, selected: themeChoice() === value }, text)));
  return h("section", { class: "settings-section" }, h("h3", null, "Appearance"), field("Theme", select));
}

function editorSection(): HTMLElement {
  const now = preferences();
  const number = (key: "fontSize" | "tabWidth"): HTMLInputElement => {
    const input = h("input", { type: "number", ...LIMITS[key], step: 1, value: now[key], onchange: () => {
      if (Number.isInteger(input.valueAsNumber)) setPreference(key, input.valueAsNumber);
      input.value = String(preferences()[key]);
    } });
    return input;
  };
  const check = (key: "wrap" | "autosave" | "formatOnSave" | "notify", text: string, hint?: string): HTMLElement => {
    const box = h("input", { type: "checkbox", id: uid(key), checked: now[key], onchange: async () => {
      if (key === "notify" && box.checked && !(await allowNotifications())) {
        box.checked = false;
        toastError(new Error("This browser does not let Khula show notifications."));
      }
      setPreference(key, box.checked);
    } });
    return h("div", { class: "check" }, box, h("label", { for: box.id }, text), hint ? h("p", { class: "hint-text" }, hint) : null);
  };
  return h("section", { class: "settings-section" }, h("h3", null, "Editor"),
    h("div", { class: "columns" }, field("Font size", number("fontSize")),
      field("Tab width", number("tabWidth"), "A file that is already indented keeps its own way.")),
    check("wrap", "Wrap long lines"),
    check("autosave", "Save by itself", "A second after you stop typing."),
    check("formatOnSave", "Format when I save", "With the project\u2019s own Prettier, Biome, Ruff or Black, or else the language server. Needs a trusted folder."),
    check("notify", "Tell me when the agent needs an answer or has finished", "A system notification, only while you are in another window."));
}

export function openSettings(): void {
  const { settings } = store.state;
  if (!settings || document.querySelector(".settings")) return;
  const check = modelCheck();
  const key = keySection(() => {
    const { model } = store.state.settings ?? settings;
    check.run(model);
  });
  const model = modelSection(settings, key.show, check.run);
  model.checkSlot.append(check.element);
  openDialog({ title: "Settings", class: "settings", body: [model.element, key.element, outsideSection(), mcpSection(), skillsSection(), projectSection(), limitsSection(), editorSection(), languagesSection(), looksSection(), updateSection()], onClose: () => { closeMcpSection(); closeOutsideSection(); closeLanguagesSection(); } });
}
