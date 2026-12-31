/** Starts the window: styles, panels, commands, then the connection. */
import "./styles/base.css";
import "./styles/workbench.css";
import "./styles/agent.css";
import "./styles/dialogs.css";
import "./parts/theme.ts";
import { startApp } from "./app.ts";
import { available, listenForShortcuts, register, runCommand, showKeys } from "./commands.ts";
import type { Command } from "./commands.ts";
import { append, h } from "./lib/dom.ts";
import { rpc } from "./lib/rpc.ts";
import { label } from "./lib/visible.ts";
import { nextRegion, showView, toggleAgent, toggleSide, toggleTerminal, workbench } from "./layout.ts";
import { followActivity, openActivity } from "./panels/activity.ts";
import { renameSymbol } from "./panels/changes.ts";
import { focusRequest } from "./panels/agent.ts";
import { focusComposer, mentionCurrent, useSkill } from "./panels/composer.ts";
import { pickSkill } from "./panels/skills.ts";
import { activePath, closeTab, focusEditor, hasActiveFile, openFile, saveActive, stepTab } from "./panels/editor.ts";
import { newFile, revealInTree } from "./panels/files.ts";
import { openBranches, sync } from "./panels/git.ts";
import { followHistory, openHistory } from "./panels/history.ts";
import { openSettings } from "./panels/settings.ts";
import { connectionBar } from "./panels/statusbar.ts";
import { create as createTerminal, toggleTerminalReader } from "./panels/terminal.ts";
import { askTrustWhenNeeded, openTrustPrompt } from "./panels/trust.ts";
import { checkAtStart } from "./panels/updates.ts";
import { openFolderDialog, welcomeScreen } from "./panels/welcome.ts";
import { mountLiveRegions } from "./parts/announce.ts";
import { openPicker } from "./parts/picker.ts";
import type { PickerItem } from "./parts/picker.ts";
import { setTheme, theme } from "./parts/theme.ts";
import { mountToasts } from "./parts/toast.ts";
import { newSession, setMode, stop } from "./session.ts";
import { store } from "./state.ts";

const hasProject = (): boolean => store.state.project !== null;
const isTrusted = (): boolean => store.state.project?.trusted ?? false;
const hasRepo = (): boolean => store.state.git?.isRepo ?? false;

/** Files by name; "name:12" goes to a line, and ">" lists commands instead. */
async function findFiles(query: string): Promise<PickerItem[]> {
  if (query.startsWith(">")) return findCommands(query.slice(1));
  const place = /^(.*?):(\d+)(?::(\d+))?$/.exec(query);
  const paths = await rpc.call("search.files", { query: (place?.[1] ?? query).trim() });
  return paths.slice(0, 60).map((path) => {
    const cut = path.lastIndexOf("/") + 1;
    return {
      content: [h("span", null, label(path.slice(cut))), h("small", null, label(path.slice(0, cut)))],
      run: () => void openFile(path, place ? { line: Number(place[2]), column: Number(place[3] ?? 1) } : undefined),
    };
  });
}

function findCommands(query: string): PickerItem[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return available()
    .filter((command) => words.every((word) => command.title.toLowerCase().includes(word)))
    .map((command) => ({
      content: [h("span", null, command.title), command.keys ? h("kbd", null, showKeys(command.keys)) : null],
      run: () => runCommand(command.id),
    }));
}

const quickOpen = (initial = ""): void => openPicker({
  label: "Find a file", placeholder: "File name, or > for commands", initial,
  empty: "No file matches that name.", find: findFiles,
});
const palette = (): void => openPicker({
  label: "Commands", placeholder: "What do you want to do?", empty: "No command matches that.", find: findCommands,
});

const command = (id: string, title: string, run: () => void, more: Partial<Command> = {}): Command => ({ id, title, run, ...more });

register(
  command("quick-open", "Find a file by name", () => quickOpen(), { keys: "Mod+P", enabled: hasProject }),
  command("palette", "Show all commands", palette, { keys: "Mod+Shift+P", inTerminal: true }),
  command("save", "Save file", () => void saveActive(), { keys: "Mod+S", enabled: hasActiveFile }),
  command("new-file", "New file", () => { showView("files"); newFile(); }, { enabled: hasProject }),
  command("close-tab", "Close editor tab", () => void closeTab(), { keys: "Alt+W", enabled: hasProject }),
  command("next-tab", "Next editor tab", () => stepTab(1), { keys: "Alt+PageDown", enabled: hasProject }),
  command("previous-tab", "Previous editor tab", () => stepTab(-1), { keys: "Alt+PageUp", enabled: hasProject }),
  command("reveal", "Show the open file in the tree", () => { const path = activePath(); showView("files"); if (path) void revealInTree(path); }, { enabled: hasActiveFile }),
  command("rename-symbol", "Rename symbol in all files", () => void renameSymbol(), { keys: "F2", within: ".code-host", enabled: () => hasActiveFile() && isTrusted() }),
  command("open-folder", "Open another folder", openFolderDialog),
  command("show-files", "Show files", () => showView("files"), { keys: "Mod+Shift+E", enabled: hasProject }),
  command("show-search", "Search in files", () => showView("search"), { keys: "Mod+Shift+F", enabled: hasProject }),
  command("show-git", "Show Git", () => showView("git"), { keys: "Mod+Shift+G", enabled: hasProject }),
  command("branches", "Git: switch or create a branch", openBranches, { enabled: hasRepo }),
  command("git-history", "Git: show the history", () => openHistory(), { enabled: hasRepo }),
  command("file-history", "Git: show the history of the open file", () => openHistory(activePath()), { enabled: () => hasRepo() && hasActiveFile() }),
  command("git-push", "Git: push", () => { showView("git"); void sync("git.push"); }, { enabled: hasRepo }),
  command("git-pull", "Git: pull", () => { showView("git"); void sync("git.pull"); }, { enabled: hasRepo }),
  command("toggle-side", "Show or hide the side panel", () => toggleSide(), { keys: "Mod+B", enabled: hasProject }),
  command("toggle-agent", "Show or hide the agent panel", () => toggleAgent(), { keys: "Mod+Alt+B", enabled: hasProject }),
  command("toggle-terminal", "Show or hide the terminal", () => toggleTerminal(), { keys: "Ctrl+`", inTerminal: true, enabled: hasProject }),
  command("new-terminal", "New terminal", () => { toggleTerminal(true); void createTerminal(); }, { enabled: isTrusted }),
  command("terminal-reader", "Turn terminal screen reader mode on or off", toggleTerminalReader),
  command("focus-editor", "Go to the editor", focusEditor, { enabled: hasProject }),
  command("focus-composer", "Write to the agent", () => { toggleAgent(true); focusComposer(); }, { keys: "Mod+L", enabled: hasProject }),
  command("mention", "Mention the open file or selection to the agent", () => { toggleAgent(true); mentionCurrent(); }, { enabled: hasActiveFile }),
  command("skill", "Use a skill in your message", () => { toggleAgent(true); void pickSkill(useSkill); }, { enabled: hasProject }),
  command("review", "Go to the request that needs approval", () => { toggleAgent(true); focusRequest(); }, { enabled: () => Boolean(store.state.session?.pending.length) }),
  command("new-session", "New agent session", () => { toggleAgent(true); newSession(); focusComposer(); }, { enabled: hasProject }),
  command("stop", "Stop the agent", () => void stop(), { enabled: () => store.state.session?.running ?? false }),
  command("mode-ask", "Agent mode: Ask", () => void setMode("ask"), { enabled: hasProject }),
  command("mode-plan", "Agent mode: Plan", () => void setMode("plan"), { enabled: hasProject }),
  command("mode-auto", "Agent mode: Auto-edit", () => void setMode("auto-edit"), { enabled: isTrusted }),
  command("activity", "Open the activity log", openActivity, { enabled: hasProject }),
  command("trust", "Review trust for this folder", openTrustPrompt, { enabled: hasProject }),
  command("settings", "Settings", openSettings, { keys: "Mod+," }),
  command("theme", "Switch between dark and light", () => setTheme(theme() === "dark" ? "light" : "dark")),
  command("next-region", "Go to the next part of the window", () => nextRegion(1), { keys: "F6", inTerminal: true, enabled: hasProject }),
  command("previous-region", "Go to the previous part of the window", () => nextRegion(-1), { keys: "Shift+F6", inTerminal: true, enabled: hasProject }),
);

const app = document.getElementById("app");
if (app) append(app, [connectionBar(), welcomeScreen(), workbench()]);
mountToasts();
mountLiveRegions();
listenForShortcuts();
followActivity();
followHistory();
askTrustWhenNeeded();
startApp();
void checkAtStart();
