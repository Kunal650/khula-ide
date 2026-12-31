import { statSync } from "node:fs";
import path from "node:path";
import { app, type BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent, Notification } from "electron";
import type { HeadlessMessage } from "../cli/core.ts";
import { defaultDataDir } from "../core/state.ts";
import { APP_NAME } from "../shared/protocol.ts";
import { CoreProcess } from "./core-process.ts";
import { KeyFile } from "./keys.ts";
import { setMenu } from "./menu.ts";
import { Updater } from "./update.ts";
import { createWindow } from "./window.ts";

app.setName(APP_NAME);
// The same as in package.json; Windows shows no notifications without it.
app.setAppUserModelId("io.github.kunal650.khula");
// Inside Khula's data folder, which the core keeps closed to projects.
const userData = path.join(defaultDataDir(), "desktop");
app.setPath("userData", userData);

let window: BrowserWindow | null = null;
let reloads = 0;
let stopped = false;

/** A folder given on the command line, as in: khula ~/my-project */
function folderArgument(): string | null {
  const args = process.argv.slice(1).filter((arg) => !arg.startsWith("-"));
  // In development the first one is the path of the app itself.
  for (const arg of app.isPackaged ? args : args.slice(1)) {
    try {
      const folder = path.resolve(arg);
      if (statSync(folder).isDirectory()) return folder;
    } catch {
      // Not a folder.
    }
  }
  return null;
}

const core = new CoreProcess({
  // Both files are in dist: desktop/main.cjs and core/main.js.
  entry: path.join(__dirname, "..", "core", "main.js"),
  keys: new KeyFile(path.join(userData, "keys.json")),
  folder: folderArgument(),
  onCrash: () => void offerRestart(),
});
const ownOrigin = () => core.address?.origin ?? null;

/** Loads the page from the start. The query makes the address a new one, so that it does. */
function load(): void {
  if (!window || !core.address) return;
  const { origin, token } = core.address;
  // Rejects when the user stays because of unsaved changes, which is fine.
  window.loadURL(`${origin}/?load=${++reloads}#token=${token}`).catch(() => {});
}

async function offerRestart(): Promise<void> {
  if (!window) return; // Also without a window at all, where the terminal says it.
  const { response } = await dialog.showMessageBox(window, {
    type: "error",
    message: `${APP_NAME}'s core process stopped unexpectedly.`,
    detail: "Running commands and terminals have ended. Files that were saved are safe. Restart it to go on.",
    buttons: ["Restart", "Quit"],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 1) return app.quit();
  try {
    await core.start();
    load();
  } catch (error) {
    fail(error);
  }
}

function fail(error: unknown): void {
  console.error(error);
  dialog.showErrorBox(`${APP_NAME} could not start`, error instanceof Error ? error.message : String(error));
  app.exit(1);
}

/** The window, if the call comes from Khula's own page in it. */
function ownWindow(event: IpcMainInvokeEvent): BrowserWindow {
  const frame = event.senderFrame;
  if (!window || event.sender !== window.webContents || frame !== window.webContents.mainFrame || frame.origin !== ownOrigin()) {
    throw new Error("Not allowed.");
  }
  return window;
}

const OCCASIONS = { approval: "The agent needs your answer to go on.", finished: "The agent has finished." };
/** Kept, as a notification that is collected as garbage no longer reacts to a click. */
let notification: Notification | null = null;

ipcMain.handle("khula:notify", (event, occasion: unknown): void => {
  const target = ownWindow(event);
  if (occasion !== "approval" && occasion !== "finished") throw new Error("Not allowed.");
  if (target.isFocused() || !Notification.isSupported()) return;
  notification?.close();
  notification = new Notification({ title: APP_NAME, body: OCCASIONS[occasion] });
  notification.on("click", () => {
    if (window?.isMinimized()) window.restore();
    window?.show();
    window?.focus();
  });
  notification.show();
  if (occasion === "approval") target.flashFrame(true);
});

ipcMain.handle("khula:pick-folder", async (event): Promise<string | null> => {
  const result = await dialog.showOpenDialog(ownWindow(event), { title: "Open a project", properties: ["openDirectory", "createDirectory"] });
  return result.canceled ? null : result.filePaths[0] ?? null;
});

const updater = new Updater(path.join(userData, "updates"));
ipcMain.handle("khula:version", (event) => { ownWindow(event); return app.getVersion(); });
ipcMain.handle("khula:update-check", (event) => { ownWindow(event); return updater.check(); });
// Takes nothing from the page: what is installed is what the check has found.
ipcMain.handle("khula:update-install", (event) => updater.install(ownWindow(event)));

async function start(): Promise<void> {
  await app.whenReady();
  setMenu(load);
  await core.start();
  window = createWindow(path.join(__dirname, "preload.cjs"), ownOrigin);
  window.on("focus", () => window?.flashFrame(false));
  window.on("closed", () => { window = null; });
  load();
}

/** For "khula run" in a terminal: the core with the stored keys, and no window. Ends with the program that asked. */
async function headless(): Promise<void> {
  const tell = (message: HeadlessMessage): void => void process.send?.(message);
  process.on("disconnect", () => void core.stop().finally(() => app.exit(0)));
  try {
    app.dock?.hide();
    await app.whenReady();
    const { origin, token } = await core.start();
    tell({ type: "ready", origin, token });
  } catch (error) {
    tell({ type: "failed", message: error instanceof Error ? error.message : String(error) });
    app.exit(1);
  }
}

if (process.argv.includes("--khula-headless") && process.send) {
  void headless();
} else if (app.requestSingleInstanceLock()) {
  app.on("second-instance", () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.on("window-all-closed", () => app.quit());
  // After the windows have closed, so that they can still save or refuse.
  app.on("will-quit", (event) => {
    if (stopped) return;
    event.preventDefault();
    void core.stop().then(() => {
      stopped = true;
      updater.quitting();
      app.quit();
    });
  });
  start().catch(fail);
} else {
  app.quit();
}
