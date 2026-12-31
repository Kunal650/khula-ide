/** Every named action, with its shortcut: one list for the palette and the keyboard. */

export interface Command {
  id: string;
  title: string;
  /** "Mod" is Ctrl, or Cmd on a Mac. */
  keys?: string;
  /** Also works while the terminal has focus, where most Ctrl keys belong to the shell. */
  inTerminal?: boolean;
  /** The keys belong to this part of the window only. Elsewhere they keep their other meaning. */
  within?: string;
  enabled?: () => boolean;
  run: () => void;
}

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const commands = new Map<string, Command>();

export function register(...list: Command[]): void {
  for (const command of list) commands.set(command.id, command);
}

export const available = (): Command[] =>
  [...commands.values()].filter((command) => command.enabled?.() ?? true);

export function runCommand(id: string): void {
  const command = commands.get(id);
  if (command && (command.enabled?.() ?? true)) command.run();
}

export const keysFor = (id: string): string => showKeys(commands.get(id)?.keys ?? "");

export const showKeys = (keys: string): string =>
  isMac
    ? keys.replace("Mod", "\u2318").replace("Shift", "\u21e7").replaceAll("+", "")
    : keys.replace("Mod", "Ctrl");

function matches(keys: string, event: KeyboardEvent): boolean {
  const parts = keys.split("+");
  const key = parts.pop() ?? "";
  // Ctrl+` stays Ctrl on a Mac, where Cmd+` switches windows.
  const mod = parts.includes("Mod");
  const ctrl = parts.includes("Ctrl");
  return event.shiftKey === parts.includes("Shift")
    && event.altKey === parts.includes("Alt")
    && event.metaKey === (isMac && mod)
    && event.ctrlKey === ((!isMac && mod) || ctrl)
    && (event.key.toLowerCase() === key.toLowerCase() || (key === "`" && event.code === "Backquote"));
}

export function listenForShortcuts(): void {
  window.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    const command = [...commands.values()].find((c) => c.keys && matches(c.keys, event));
    if (!command) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest(".xterm") && !command.inTerminal) return;
    if (command.within && !target?.closest(command.within)) return;
    // A modal other than the picker owns the keyboard.
    if (document.querySelector("dialog[open]:not(.picker)")) {
      if (command.keys?.includes("Mod")) event.preventDefault();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat && (command.enabled?.() ?? true)) command.run();
  }, true);
}
