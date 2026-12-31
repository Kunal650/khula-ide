/** A small popup menu for context actions. */
import { h, rovingKeys } from "../lib/dom.ts";

export interface MenuItem {
  label: string;
  run: () => void;
  danger?: boolean;
  shortcut?: string;
}

export function openMenu(items: MenuItem[], at: { x: number; y: number }, name: string): void {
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
      type: "button", role: "menuitem", tabindex: "-1", class: item.danger ? "danger" : null,
      onclick: () => { close(true); item.run(); },
    }, h("span", null, item.label), item.shortcut ? h("kbd", null, item.shortcut) : null)));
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
  menu.style.top = `${Math.max(4, Math.min(at.y, innerHeight - box.height - 4))}px`;
  menu.querySelector("button")?.focus();
  window.addEventListener("pointerdown", outside, true);
}
