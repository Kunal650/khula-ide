/** Modal dialogs on the native <dialog>, which traps and restores focus itself. */
import { append, h, uid } from "../lib/dom.ts";
import type { Child } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";

export interface DialogOptions {
  title: string;
  class?: string;
  body: Child[];
  /** Gets a close function; its buttons go in the footer. */
  footer?: (close: () => void) => Child[];
  onClose?: () => void;
  alert?: boolean;
}

export function openDialog(options: DialogOptions): { element: HTMLDialogElement; close: () => void } {
  const titleId = uid("dialog-title");
  const bodyId = uid("dialog-body");
  const element = h("dialog", {
    class: `dialog ${options.class ?? ""}`,
    role: options.alert ? "alertdialog" : null,
    "aria-labelledby": titleId,
    "aria-describedby": options.alert ? bodyId : null,
  });
  const close = (): void => element.close();
  element.addEventListener("close", () => {
    element.remove();
    options.onClose?.();
  });
  append(element, [
    h("header", { class: "dialog-head" },
      h("h2", { id: titleId }, options.title),
      h("button", { type: "button", class: "icon-button", "aria-label": "Close", onclick: close }, icon("close"))),
    h("div", { class: "dialog-body", id: bodyId }, options.body),
    options.footer ? h("footer", { class: "dialog-foot" }, options.footer(close)) : null,
  ]);
  document.body.append(element);
  element.showModal();
  element.querySelector<HTMLElement>("[data-autofocus]")?.focus();
  return { element, close };
}

export interface Choice<T extends string> {
  value: T;
  label: string;
  style?: "primary" | "danger";
}

/** Asks a question. Resolves to null when dismissed; the last choice has focus. */
export function choose<T extends string>(
  title: string, text: Child[], choices: Choice<T>[],
): Promise<T | null> {
  return new Promise((resolve) => {
    openDialog({
      title, alert: true, class: "dialog-small", body: text,
      footer: (close) => choices.map((choice) => h("button", {
        type: "button",
        class: `button ${choice.style ? `button-${choice.style}` : ""}`,
        // The harmless way out is focused, so a stray Enter destroys nothing.
        "data-autofocus": choice.style !== "danger" && choice === choices.find((c) => c.style !== "danger"),
        // Answer now: the close event comes later, and by then the person may
        // already have sent a message that depends on the answer.
        onclick: () => { close(); resolve(choice.value); },
      }, choice.label)),
      onClose: () => resolve(null),
    });
  });
}

export async function confirmDanger(title: string, text: Child[], action: string): Promise<boolean> {
  return (await choose(title, text, [
    { value: "no", label: "Cancel" },
    { value: "yes", label: action, style: "danger" },
  ])) === "yes";
}
