/**
 * What the window remembers. localStorage gives it back at once after a reload,
 * and never throws here. It does not outlive the desktop app, or a core on
 * another port, so the core keeps a copy, which is fetched when the window connects.
 */
import { debounce } from "./dom.ts";
import { rpc } from "./rpc.ts";
import { Emitter } from "./store.ts";

const PREFIX = "khula:";

/** Values from the core have just arrived: whatever was read before may be old. */
export const remembered = new Emitter<void>();

const ownKeys = (): string[] => {
  try { return Object.keys(localStorage).filter((key) => key.startsWith(PREFIX)); } catch { return []; }
};
/** What this window had before it saved anything itself. That is newer than the core's copy. */
const before = new Set(ownKeys());
let fetched = false;

export function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

function keep(key: string, value: unknown): void {
  try {
    if (value === undefined || value === null) localStorage.removeItem(PREFIX + key);
    else localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch { /* storage is full or blocked: only convenience is lost */ }
}

const unsent = new Map<string, unknown>();
function send(): void {
  if (!rpc.ready) return; // Sent with the next change, or when connected again.
  for (const [key, value] of unsent) rpc.call("window.save", { key, value }).catch(() => {});
  unsent.clear();
}
const sendSoon = debounce(250, send);
window.addEventListener("pagehide", send);

export function save(key: string, value: unknown): void {
  const same = JSON.stringify(load(key, null)) === JSON.stringify(value ?? null);
  keep(key, value);
  // Before the core's copy is here, a panel that draws itself would overwrite it.
  if (!fetched || same) return;
  unsent.set(key, value ?? null);
  sendSoon();
}

/** Called each time the window connects; only the first time brings anything. */
export async function fetchRemembered(): Promise<void> {
  if (fetched) return send();
  const values = await rpc.call("window.load", {}).catch(() => null);
  if (!values) return;
  for (const [key, value] of Object.entries(values)) if (!before.has(PREFIX + key)) keep(key, value);
  fetched = true;
  remembered.emit();
}
