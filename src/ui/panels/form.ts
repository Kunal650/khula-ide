/** Pieces that the forms in Settings share. */
import { append, h, uid } from "../lib/dom.ts";
import type { Child } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { errorText } from "../lib/rpc.ts";
import { announce } from "../parts/announce.ts";

export function field(text: string, control: HTMLElement, hint?: Child): HTMLElement {
  control.id ||= uid("field");
  const hintId = uid("hint");
  if (hint) control.setAttribute("aria-describedby", hintId);
  return h("div", { class: "field" }, h("label", { for: control.id }, text), control, hint ? h("p", { class: "hint-text", id: hintId }, hint) : null);
}

/** A line under a form that says how saving went. */
export function outcome(busy = "Saving\u2026"): { element: HTMLElement; run: (action: () => Promise<unknown>, done: string | (() => string)) => Promise<boolean> } {
  const element = h("p", { class: "outcome" });
  return {
    element,
    run: async (action, done) => {
      element.className = "outcome";
      element.textContent = busy;
      try {
        await action();
        const text = typeof done === "string" ? done : done();
        element.textContent = text;
        announce(text);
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

export interface SecretRows {
  list: HTMLElement;
  add: HTMLElement;
  /** Whether a value is stored for one of them. */
  hasValues: () => boolean;
  /** To be called when something else in the form has changed. */
  sync: () => void;
  read: () => { secretNames: string[]; secrets: Record<string, string> };
}

/** Names and values of secrets. A stored value is never shown, only that there is one. `isMoved`: what is stored is not for this program any more. */
export function secretRows(names: readonly string[], missing: readonly string[], isMoved: () => boolean, onChange: () => void): SecretRows {
  const text = { type: "text", autocomplete: "off", spellcheck: "false" };
  interface Row { element: HTMLElement; name: HTMLInputElement; value: HTMLInputElement; hasValue: boolean; sync: () => void }
  const rows: Row[] = [];
  const list = h("div", { class: "secret-rows" });
  const addRow = (secret: string, hasValue: boolean): Row => {
    const row: Row = {
      hasValue,
      name: h("input", { ...text, value: secret, "aria-label": "Name of the secret" }),
      value: h("input", { type: "password", autocomplete: "off", spellcheck: "false", "aria-label": `Value${secret ? ` of ${secret}` : ""}`, placeholder: "Value" }),
      element: h("div", { class: "secret-row" }),
      sync: () => {
        const kept = row.hasValue && !isMoved() && row.name.value.trim() === secret;
        row.value.placeholder = kept ? "Saved. Leave empty to keep it." : row.hasValue ? "Enter the value again" : "Value";
      },
    };
    row.name.addEventListener("input", () => {
      row.value.setAttribute("aria-label", `Value of ${row.name.value.trim() || "the secret"}`);
      onChange();
    });
    append(row.element, [row.name, row.value, h("button", { type: "button", class: "icon-button", "aria-label": `Remove ${secret || "this secret"}`, onclick: () => {
      rows.splice(rows.indexOf(row), 1);
      row.element.remove();
      add.focus();
    } }, icon("close"))]);
    rows.push(row);
    list.append(row.element);
    return row;
  };
  const add = h("button", { type: "button", class: "button button-small", onclick: () => { addRow("", false).name.focus(); onChange(); } }, "Add a secret");
  for (const secret of names) addRow(secret, !missing.includes(secret));
  return {
    list, add,
    hasValues: () => rows.some((row) => row.hasValue),
    sync: () => { for (const row of rows) row.sync(); },
    read: () => {
      const secrets: Record<string, string> = {};
      const secretNames: string[] = [];
      for (const row of rows) {
        const secret = row.name.value.trim();
        if (!secret && !row.value.value) continue;
        secretNames.push(secret);
        if (row.value.value) secrets[secret] = row.value.value.trim();
      }
      return { secretNames, secrets };
    },
  };
}
