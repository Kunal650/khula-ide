/** How the person likes the editor. Kept by the window, and applied at once. */
import { load, remembered, save } from "./storage.ts";
import { Emitter } from "./store.ts";

export interface Preferences {
  fontSize: number;
  /** For files that do not show by themselves how they are indented. */
  tabWidth: number;
  wrap: boolean;
  autosave: boolean;
  formatOnSave: boolean;
  /** A system notification when the agent waits and Khula is in the background. */
  notify: boolean;
  /** Ask GitHub for a new version at each start. Off until the person turns it on: Khula contacts nobody by itself. */
  checkUpdates: boolean;
}

const DEFAULTS: Preferences = { fontSize: 13, tabWidth: 4, wrap: false, autosave: false, formatOnSave: false, notify: true, checkUpdates: false };
export const LIMITS = { fontSize: { min: 9, max: 32 }, tabWidth: { min: 1, max: 12 } } as const;

function read(): Preferences {
  const saved = load<Partial<Record<keyof Preferences, unknown>>>("preferences", {});
  const next = { ...DEFAULTS };
  for (const key of ["wrap", "autosave", "formatOnSave", "notify", "checkUpdates"] as const) {
    if (typeof saved[key] === "boolean") next[key] = saved[key];
  }
  for (const key of ["fontSize", "tabWidth"] as const) {
    const value = saved[key];
    if (Number.isInteger(value)) next[key] = Math.min(LIMITS[key].max, Math.max(LIMITS[key].min, value as number));
  }
  return next;
}

let current = read();
export const preferences = (): Readonly<Preferences> => current;
export const preferencesChanged = new Emitter<void>();

export function setPreference<K extends keyof Preferences>(key: K, value: Preferences[K]): void {
  save("preferences", { ...current, [key]: value });
  current = { ...current, [key]: value };
  current = read();
  preferencesChanged.emit();
}

remembered.on(() => {
  current = read();
  preferencesChanged.emit();
});
