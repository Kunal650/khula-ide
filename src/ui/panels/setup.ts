/** The first step for a new user: choose a provider, enter a key, pick a model. Settings has the rest. */
import { serverOf } from "../../shared/models.ts";
import type { ModelConfig, Settings } from "../../shared/protocol.ts";
import { fill, h } from "../lib/dom.ts";
import { rpc } from "../lib/rpc.ts";
import { label } from "../lib/visible.ts";
import { openDialog } from "../parts/dialog.ts";
import { store } from "../state.ts";
import { field, outcome } from "./form.ts";
import { openSettings } from "./settings.ts";

interface Choice {
  name: string;
  about: string;
  server: Pick<ModelConfig, "provider" | "baseUrl">;
  /** Where to get a key, or for a local server, the server itself. */
  link: { text: string; url: string };
  local?: boolean;
  /** Shown first in the list, in this order. */
  prefer: RegExp[];
  /** Models that cannot write code. */
  hide?: RegExp;
}

const CHOICES: Choice[] = [
  { name: "Claude", about: "Anthropic. Needs a key; you pay Anthropic for use.", server: { provider: "anthropic" },
    link: { text: "Get a key from Anthropic", url: "https://platform.claude.com/settings/keys" }, prefer: [/^claude-opus-5-6/, /^claude-sonnet-5-6/, /^claude-haiku-5-5/] },
  { name: "Gemini", about: "Google. Needs a key.", server: { provider: "openai-compatible", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" },
    link: { text: "Get a key from Google", url: "https://aistudio.google.com/apikey" }, prefer: [/flash-lite$/, /flash$/, /^gemini-helium$/],
    hide: /image|tts|live|embed|veo|imagen|audio|transcribe|translate|omni|banana|aqa|robotics|lyria|genie/ },
  { name: "OpenAI", about: "Needs a key; you pay OpenAI for use.", server: { provider: "openai-compatible", baseUrl: "https://api.openai.com/v1" },
    link: { text: "Get a key from OpenAI", url: "https://platform.openai.com/api-keys" }, prefer: [/^gpt-6-luna$/, /^gpt-6\.1-terra$/, /^gpt-6\.2-sol$/, /^gpt-6/],
    hide: /image|tts|audio|realtime|embed|whisper|moderation|sora|transcribe|dall-e|babbage|davinci|instruct/ },
  { name: "Ollama", about: "Runs on this computer. Free, and nothing leaves it.", server: { provider: "openai-compatible", baseUrl: "http://localhost:11434/v1" },
    link: { text: "Get Ollama", url: "https://ollama.com/download" }, local: true, prefer: [/coder/, /^qwen/], hide: /embed/ },
  { name: "LM Studio", about: "Runs on this computer. Free, and nothing leaves it.", server: { provider: "openai-compatible", baseUrl: "http://localhost:1234/v1" },
    link: { text: "Get LM Studio", url: "https://lmstudio.ai" }, local: true, prefer: [/coder/, /^qwen/], hide: /embed/ },
];

/** Whether a message has a chance to be answered: a key is there, or none is needed. */
export function modelReady({ model, keyedServers }: Settings): boolean {
  const server = serverOf(model);
  if (!model.model || server === null) return false;
  // Servers of one's own often need no key. The well-known ones do.
  return keyedServers.includes(server) || !CHOICES.some((choice) => !choice.local && serverOf(choice.server) === server);
}

function sorted(ids: string[], { prefer, hide }: Choice): string[] {
  const rank = (id: string): number => { const at = prefer.findIndex((pattern) => pattern.test(id)); return at < 0 ? prefer.length : at; };
  const fitting = ids.filter((id) => !hide?.test(id));
  // Within a rank, higher version numbers first.
  return (fitting.length ? fitting : ids).toSorted((a, b) => rank(a) - rank(b) || b.localeCompare(a, "en", { numeric: true }));
}

/** Calls `done` once a model is connected. */
export function setupForm(done: () => void): HTMLElement {
  const details = h("div", { class: "setup-details" });
  const show = (choice: Choice): void => {
    const hasKey = (): boolean => store.state.settings?.keyedServers.includes(serverOf(choice.server) ?? "") ?? false;
    const key = h("input", { type: "password", autocomplete: "off", spellcheck: "false" });
    const model = h("select");
    const pick = h("div", { class: "setup-pick", hidden: true });
    const status = outcome("Asking the server\u2026");
    const connect = async (): Promise<void> => {
      pick.hidden = true;
      const typed = key.value.trim();
      const ok = await status.run(async () => {
        if (typed) {
          store.set({ settings: await rpc.call("settings.setKey", { ...choice.server, key: typed }) });
          key.value = "";
        } else if (!choice.local && !hasKey()) throw new Error("Paste your key first.");
        const ids = sorted(await rpc.call("settings.models", choice.server), choice);
        if (!ids.length) throw new Error(choice.local ? `${choice.name} is running but has no model yet. Download one there, then try again.` : "The server did not name any model.");
        fill(model, ids.map((id) => h("option", { value: id }, label(id))));
      }, "Connected. Choose a model: small ones answer faster, large ones manage more.");
      if (ok) { pick.hidden = false; model.focus(); }
    };
    const use = async (): Promise<void> => {
      const next = { ...choice.server, model: model.value };
      const ok = await status.run(async () => {
        const check = await rpc.call("settings.checkModel", next);
        if (check.result === "failed") throw new Error(check.message);
        store.set({ settings: await rpc.call("settings.setModel", next) });
      }, "Ready.");
      if (ok) done();
    };
    pick.append(field("Model", model), h("button", { type: "button", class: "button button-primary", onclick: () => void use() }, "Use this model"));
    fill(details, h("form", { onsubmit: (event) => { event.preventDefault(); void connect(); } },
      h("p", null, `${choice.about} `, h("a", { href: choice.link.url, target: "_blank", rel: "noreferrer" }, choice.link.text), "."),
      choice.local
        ? h("p", { class: "hint-text" }, `Install and start ${choice.name}, and download a model that supports tools there.`)
        : field(`Your ${choice.name} key`, key, [hasKey() ? "A key is saved already. Leave this empty to use it. " : "", store.state.settings?.keysPersisted
          ? "Kept in your system\u2019s keychain and sent only to this provider." : "Kept in memory only, and sent only to this provider."].join("")),
      h("div", { class: "row" }, h("button", { type: "submit", class: "button" }, "Connect"), status.element)), pick);
    if (choice.local) void connect(); else key.focus();
  };
  const choices = CHOICES.map((choice) => {
    const button: HTMLButtonElement = h("button", { type: "button", class: "chip", "aria-pressed": "false", onclick: () => {
      for (const other of choices) other.setAttribute("aria-pressed", String(other === button));
      show(choice);
    } }, choice.name);
    return button;
  });
  return h("div", { class: "setup" },
    h("div", { class: "presets", role: "group", "aria-label": "Provider" }, choices,
      h("button", { type: "button", class: "chip", onclick: openSettings }, "Another server\u2026")),
    details);
}

export function openSetup(): void {
  const { close } = openDialog({ title: "Connect an AI model", class: "setup-dialog", body: [
    h("p", null, "Khula has no AI of its own. It talks directly to the provider you choose."), setupForm(() => close())] });
}
