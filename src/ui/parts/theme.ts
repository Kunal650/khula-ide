/** Dark or light: follows the system unless the person picks one. */
import { load, remembered, save } from "../lib/storage.ts";
import { Emitter } from "../lib/store.ts";

export type ThemeChoice = "system" | "dark" | "light";

const systemDark = matchMedia("(prefers-color-scheme: dark)");
let choice = load<ThemeChoice>("theme", "system");

export const themeChanged = new Emitter<"dark" | "light">();
export const themeChoice = (): ThemeChoice => choice;
export const theme = (): "dark" | "light" =>
  choice === "system" ? (systemDark.matches ? "dark" : "light") : choice;

function apply(): void {
  document.documentElement.dataset["theme"] = theme();
  themeChanged.emit(theme());
}

export function setTheme(next: ThemeChoice): void {
  choice = next;
  save("theme", next === "system" ? null : next);
  apply();
}

/** A palette colour, for the widgets that cannot use CSS variables. */
export const color = (name: string): string =>
  getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim();

systemDark.addEventListener("change", apply);
remembered.on(() => {
  choice = load<ThemeChoice>("theme", "system");
  apply();
});
apply();
