/** Pieces that the forms in Settings share. */
import { h, uid } from "../lib/dom.ts";
import type { Child } from "../lib/dom.ts";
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
