/** A small popup menu for context actions. */
import { h, rovingKeys } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { label } from "../lib/visible.ts";

export interface MenuItem {
  label: string;
  run: () => void;
  danger?: boolean;
  shortcut?: string;
  /** Smaller text under the label. */
  detail?: string;
  /** Makes it one of several to choose from. */
  checked?: boolean;
}

export function openMenu(items: MenuItem[], at: { x: number; y: number; above?: boolean }, name: string): void {
  const before = document.activeElement as HTMLElement | null;
  const close = (restore: boolean): void => {
    window.removeEventListener("pointerdown", outside, true);
    menu.remove();
    if (restore) before?.focus();
  };
  const outside = (event: Event): void => {
    if (!menu.contains(event.target as Node)) close(false);
  };
  const menu = h("div", { class: "menu", role: "menu", "aria-label": name },
    items.map((item) => h("button", {
      type: "button", tabindex: "-1",
      role: item.checked === undefined ? "menuitem" : "menuitemradio", "aria-checked": item.checked === undefined ? null : String(item.checked), class: item.danger ? "danger" : null,
      onclick: () => { close(true); item.run(); },
    }, item.checked === undefined ? null : h("span", { class: "menu-check" }, item.checked ? icon("check", 14) : null),
      h("span", { class: "menu-text" }, label(item.label), item.detail ? h("small", null, label(item.detail)) : null), item.shortcut ? h("kbd", null, item.shortcut) : null)));
  rovingKeys(menu, "button", "vertical");
  menu.addEventListener("keydown", (event) => {
    if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }
  });
  document.body.append(menu);
  const box = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(at.x, innerWidth - box.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(at.above ? at.y - box.height - 4 : at.y, innerHeight - box.height - 4))}px`;
  (menu.querySelector<HTMLElement>("[aria-checked=true]") ?? menu.querySelector("button"))?.focus();
  window.addEventListener("pointerdown", outside, true);
}
