/** The user's MCP servers in Settings: state, tools, and a form to add or change one. */
import type { McpServerConfig, McpServerState } from "../../shared/protocol.ts";
import { append, fill, h, uid } from "../lib/dom.ts";
import type { Child } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { errorText, rpc } from "../lib/rpc.ts";
import { label } from "../lib/visible.ts";
import { announce } from "../parts/announce.ts";
import { confirmDanger } from "../parts/dialog.ts";
import { store } from "../state.ts";
import { field, outcome } from "./form.ts";

const STATES: Record<McpServerState["state"], string> = {
  off: "Off", connecting: "Connecting\u2026", ready: "Connected", failed: "Not connected",
};

/** Set while Settings is open. */
let show: ((servers: McpServerState[]) => void) | null = null;
let listening = false;

export function closeMcpSection(): void {
  show = null;
}

export function mcpSection(): HTMLElement {
  const list = h("ul", { class: "mcp-list" });
  const empty = h("p", { hidden: true }, "No servers yet.");
  const problem = outcome();
  const formPlace = h("div");
  const add = h("button", { type: "button", class: "button", onclick: () => openForm(null) }, "Add a server");
  let servers: McpServerState[] = [];
  /** Servers whose list of tools is unfolded. */
  const unfolded = new Set<string>();
  /** Pages to sign in at, by server, until the person has been there. */
  const pages = new Map<string, { url: string; host: string }>();

  const draw = (next: McpServerState[]): void => {
    for (const { config, state } of next) {
      if (state !== "failed") pages.delete(config.name);
      const before = servers.find((other) => other.config.name === config.name)?.state;
      if (before && before !== state && state !== "connecting") announce(`MCP server ${config.name}: ${STATES[state]}`);
    }
    servers = next;
    // The list is drawn anew on each change; the keyboard must not lose its place.
    const focused = list.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset["key"] : undefined;
    fill(list, servers.map((server) => row(server)));
    empty.hidden = servers.length > 0;
    if (focused) {
      const again = [...list.querySelectorAll<HTMLElement>("[data-key]")].find((element) => element.dataset["key"] === focused);
      (again ?? add).focus({ preventScroll: true });
    }
  };
  const run = (action: () => Promise<McpServerState[]>, done: string): Promise<boolean> =>
    problem.run(async () => draw(await action()), done);

  const row = (server: McpServerState): HTMLElement => {
    const { config, state, message, tools } = server;
    const { name } = config;
    const enabled = h("input", { type: "checkbox", id: uid("mcp"), checked: config.enabled, "data-key": `${name} enabled`, onchange: () => {
      const on = enabled.checked;
      void run(() => rpc.call("mcp.save", { config: { ...config, enabled: on } }), on ? `${name} is on.` : `${name} is off.`)
        .then((ok) => { if (!ok) enabled.checked = !on; });
    } });
    const action = (text: string, key: string, onclick: () => void, short = text): HTMLElement =>
      h("button", { type: "button", class: "button button-small", "aria-label": `${text} ${name}`, "data-key": `${name} ${key}`, onclick }, short);
    const target = config.transport === "stdio" ? [config.command, ...config.args].join(" ") : config.url;
    const details = tools.length === 0 ? null : h("details", { open: unfolded.has(name), ontoggle: () => {
      if (details?.open) unfolded.add(name); else unfolded.delete(name);
    } },
      h("summary", { "data-key": `${name} tools` }, tools.length === 1 ? "1 tool" : `${tools.length} tools`),
      h("ul", { class: "mcp-tools" }, tools.map((tool) =>
        h("li", null, h("code", null, label(tool.name)), tool.description ? h("p", null, label(tool.description)) : null))));
    const page = pages.get(name);
    // The server chose the address, so the person has to see where it leads before it opens.
    const signIn = page && /^https?:/.test(page.url) && config.transport === "http" ? h("div", { class: "card-warning" }, icon("warn"), h("div", null,
      h("p", null, h("code", null, label(new URL(config.url).host)), " sends you to ", h("strong", null, label(page.host)), " to sign in. Go on only if that is where you have your account."),
      h("div", { class: "row" },
        h("a", { class: "button button-small button-primary", href: page.url, target: "_blank", rel: "noreferrer", "data-key": `${name} page`, onclick: () => announce("Khula waits until you have signed in.") }, "Open the sign-in page"),
        action("Cancel sign-in to", "cancel", () => { pages.delete(name); draw(servers); }, "Cancel")))) : null;
    return h("li", { class: `mcp-server mcp-${state}` },
      h("div", { class: "mcp-head" },
        h("strong", null, name),
        h("span", { class: "mcp-state" }, STATES[state]),
        h("span", { class: "mcp-on" }, enabled, h("label", { for: enabled.id }, "On", h("span", { class: "sr-only" }, `: ${name}`)))),
      h("code", { class: "path" }, label(target)),
      message ? h("p", { class: state === "failed" ? "problem" : "hint-text" }, label(message)) : null,
      state === "ready" && tools.length === 0 ? h("p", { class: "hint-text" }, "This server offers no tools.") : null,
      details, signIn,
      h("div", { class: "row" },
        server.signIn === "needed" && !signIn ? action("Sign in to", "sign-in", () => void problem.run(async () => {
          pages.set(name, await rpc.call("mcp.signIn", { name }));
          draw(servers);
          list.querySelector<HTMLElement>(`[data-key="${CSS.escape(`${name} page`)}"]`)?.focus();
        }, "Look at the address, then open the page."), "Sign in") : null,
        server.signIn === "active" ? action("Sign out of", "sign-out", () => void run(() => rpc.call("mcp.signOut", { name }), `Khula forgot the sign-in to ${name}.`), "Sign out") : null,
        action("Edit", "edit", () => openForm(server)),
        config.enabled ? action("Reconnect", "reconnect", () => void run(() => rpc.call("mcp.reconnect", { name }), `${name} connects again.`)) : null,
        action("Remove", "remove", async () => {
          const sure = await confirmDanger(`Remove ${name}?`, [h("p", null, "Its settings and secret values are deleted. Rules that allow or deny its tools stay in each folder.")], "Remove server");
          if (sure) await run(() => rpc.call("mcp.remove", { name }), `${name} was removed.`);
        })));
  };

  const openForm = (server: McpServerState | null): void => {
    const names = new Set(servers.map((other) => other.config.name));
    const close = (): void => {
      fill(formPlace);
      add.hidden = false;
      const back = server && list.querySelector<HTMLElement>(`[data-key="${CSS.escape(`${server.config.name} edit`)}"]`);
      (back || add).focus();
    };
    const form = serverForm(server, names, (next) => { draw(next); close(); announce("MCP server saved."); }, close);
    add.hidden = true;
    fill(formPlace, form);
    form.querySelector<HTMLElement>("input:not([readonly]), select")?.focus();
    form.scrollIntoView({ block: "nearest" });
  };

  show = draw;
  if (!listening) {
    listening = true;
    rpc.on("mcp.changed", (next) => show?.(next));
  }
  rpc.call("mcp.list", {}).then((next) => { if (show === draw) draw(next); }, (error: unknown) => {
    problem.element.classList.add("failed");
    problem.element.textContent = errorText(error);
  });

  const titleId = uid("mcp-title");
  return h("section", { class: "settings-section", "aria-labelledby": titleId },
    h("h3", { id: titleId }, "MCP servers"),
    h("p", null, "They give the agent more tools, such as an issue tracker or a database. The agent asks before each use, and what you allow is sent to that server. Servers run only while a trusted folder is open; a folder cannot add one."),
    h("div", { class: "card-warning" }, icon("warn"), h("p", null, "A local server is a program that runs with your rights: it can read and change all your files and use the network. Add only servers you trust.")),
    empty, list, formPlace, h("div", { class: "row" }, add, problem.element));
}

function serverForm(
  server: McpServerState | null, taken: Set<string>, saved: (servers: McpServerState[]) => void, close: () => void,
): HTMLElement {
  const config = server?.config;
  const persisted = store.state.settings?.keysPersisted ?? false;
  const text = { type: "text", autocomplete: "off", spellcheck: "false" };
  const name = h("input", { ...text, value: config?.name ?? "", required: true, maxlength: 32, readonly: Boolean(config) });
  const kind = h("select", { onchange: () => sync() },
    h("option", { value: "stdio", selected: config?.transport !== "http" }, "Local program"),
    h("option", { value: "http", selected: config?.transport === "http" }, "Remote address"));
  const command = h("input", { ...text, value: config?.transport === "stdio" ? config.command : "", placeholder: "npx" });
  const args = h("textarea", { rows: 3, spellcheck: "false", value: config?.transport === "stdio" ? config.args.join("\n") : "", placeholder: "-y\n@example/mcp-server" });
  const url = h("input", { ...text, inputmode: "url", value: config?.transport === "http" ? config.url : "", placeholder: "https://example.com/mcp" });
  const status = outcome();

  const target = (): Pick<McpServerConfig, "transport"> & Record<string, unknown> => kind.value === "http"
    ? { transport: "http", url: url.value.trim() }
    : { transport: "stdio", command: command.value.trim(), args: args.value.split("\n").map((line) => line.replace(/\r$/, "")).filter((line) => line.trim()) };
  const original = JSON.stringify(target());
  const isMoved = (): boolean => config !== undefined && JSON.stringify(target()) !== original;

  // -------------------------------------------------------------- secrets

  interface Row { element: HTMLElement; name: HTMLInputElement; value: HTMLInputElement; hasValue: boolean }
  const rows: Row[] = [];
  const rowList = h("div", { class: "secret-rows" });
  const addRow = (secret: string, hasValue: boolean): Row => {
    const row: Row = {
      hasValue,
      name: h("input", { ...text, value: secret, "aria-label": "Name of the secret" }),
      value: h("input", { type: "password", autocomplete: "off", spellcheck: "false", "aria-label": `Value${secret ? ` of ${secret}` : ""}` }),
      element: h("div", { class: "secret-row" }),
    };
    row.name.addEventListener("input", () => {
      row.value.setAttribute("aria-label", `Value of ${row.name.value.trim() || "the secret"}`);
      sync();
    });
    append(row.element, [row.name, row.value, h("button", { type: "button", class: "icon-button", "aria-label": `Remove ${secret || "this secret"}`, onclick: () => {
      rows.splice(rows.indexOf(row), 1);
      row.element.remove();
      addSecret.focus();
    } }, icon("close"))]);
    const first = secret;
    row.value.placeholder = "Value";
    row.element.addEventListener("sync", () => {
      const kept = row.hasValue && !isMoved() && row.name.value.trim() === first;
      row.value.placeholder = kept ? "Saved. Leave empty to keep it." : row.hasValue ? "Enter the value again" : "Value";
    });
    rows.push(row);
    rowList.append(row.element);
    return row;
  };
  const addSecret = h("button", { type: "button", class: "button button-small", onclick: () => { addRow("", false).name.focus(); sync(); } }, "Add a secret");
  for (const secret of config?.secretNames ?? []) addRow(secret, !server?.missingSecrets.includes(secret));

  const commandField = field("Program", command, "Its name if it is on your PATH, or its full path.");
  const argsField = field("Arguments, one per line", args, "These are saved as plain text and shown in Khula. Put passwords and tokens under secrets.");
  const urlField = field("Address", url, "Starts with https://. This is saved as plain text, so it must not contain a token. If the server asks for a sign-in, save it first: you can then sign in with your browser.");
  const secretsHint = h("span");
  const movedNote = h("p", { class: "card-warning", role: "status", hidden: true }, icon("warn"),
    h("span", null, "You changed what this server is, so its saved secret values will not be used for it. Enter them again."));
  const legendId = uid("secrets");
  const sync = (): void => {
    const remote = kind.value === "http";
    commandField.hidden = argsField.hidden = remote;
    urlField.hidden = !remote;
    command.required = !remote;
    url.required = remote;
    secretsHint.textContent = `${remote ? "Sent as headers, such as Authorization with the value \u201cBearer\u201d and a token." : "Given to the program as environment variables, such as API_TOKEN."} ${persisted
      ? "Values are encrypted with a key that your system\u2019s keychain keeps."
      : "Values are kept in memory only: you enter them again after Khula stops."} They are never shown again.`;
    movedNote.hidden = !(isMoved() && rows.some((row) => row.hasValue));
    for (const row of rows) row.element.dispatchEvent(new Event("sync"));
  };
  for (const input of [command, args, url]) input.addEventListener("input", sync);
  sync();

  const save = (): void => {
    const secrets: Record<string, string> = {};
    const secretNames: string[] = [];
    for (const row of rows) {
      const secret = row.name.value.trim();
      if (!secret && !row.value.value) continue;
      secretNames.push(secret);
      if (row.value.value) secrets[secret] = row.value.value.trim();
    }
    void status.run(async () => {
      if (!config && taken.has(name.value.trim())) throw new Error("There is already a server with this name.");
      if (secretNames.includes("")) throw new Error("Give each secret a name.");
      const next = { name: name.value.trim(), enabled: config?.enabled ?? true, secretNames, ...target() } as McpServerConfig;
      saved(await rpc.call("mcp.save", { config: next, secrets }));
    }, "Saved.");
  };
  const intro: Child = config ? h("h4", null, `Change ${config.name}`) : h("h4", null, "New server");
  return h("form", { class: "mcp-form", onsubmit: (event) => { event.preventDefault(); save(); } },
    intro,
    field("Name", name, config ? "To use another name, add a new server." : "Lowercase letters, digits, \u201c-\u201d and \u201c_\u201d. Its tools and rules start with this name."),
    field("Kind", kind), commandField, argsField, urlField,
    h("div", { class: "field", role: "group", "aria-labelledby": legendId },
      h("span", { class: "field-title", id: legendId }, "Secrets"), h("p", { class: "hint-text" }, secretsHint), rowList, movedNote, h("div", null, addSecret)),
    h("div", { class: "row" }, h("button", { type: "submit", class: "button button-primary" }, "Save server"),
      h("button", { type: "button", class: "button", onclick: close }, "Cancel"), status.element));
}
