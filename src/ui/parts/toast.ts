/** Short messages in the corner. Errors stay until dismissed. */
import { h } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { errorText } from "../lib/rpc.ts";
import { announce, announceUrgent } from "./announce.ts";

const stack = h("div", { class: "toasts", role: "region", "aria-label": "Messages" });

export function mountToasts(): void {
  document.body.append(stack);
}

export function toast(text: string, kind: "info" | "error" = "info"): void {
  const close = (): void => item.remove();
  const item = h("div", { class: `toast toast-${kind}` },
    icon(kind === "error" ? "warn" : "check"),
    h("p", null, text),
    h("button", { type: "button", class: "icon-button", "aria-label": "Dismiss message", onclick: close }, icon("close", 14)),
  );
  stack.append(item);
  while (stack.children.length > 4) stack.firstElementChild?.remove();
  if (kind === "error") announceUrgent(text);
  else {
    announce(text);
    setTimeout(close, 5000);
  }
}

export const toastError = (error: unknown): void => toast(errorText(error), "error");

/** Runs an action and reports its failure; returns undefined when it failed. */
export async function attempt<T>(action: () => Promise<T>): Promise<T | undefined> {
  try {
    return await action();
  } catch (error) {
    toastError(error);
    return undefined;
  }
}
