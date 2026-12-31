import path from "node:path";
import { BrowserWindow, dialog, type Session, session, shell } from "electron";
import { APP_NAME } from "../shared/protocol.ts";

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** Only web pages go to the browser. Other schemes could start programs. */
function openExternally(url: string): void {
  if (URL.canParse(url) && new URL(url).protocol === "https:") void shell.openExternal(url);
}

/** A session that writes nothing to disk and grants the page nothing but copying text. */
function lockedSession(ownOrigin: () => string | null): Session {
  const own = session.fromPartition("khula");
  const isAllowed = (permission: string, origin: string | null) =>
    permission === "clipboard-sanitized-write" && origin !== null && origin === ownOrigin();
  own.setPermissionRequestHandler((_contents, permission, done, details) =>
    done(isAllowed(permission, originOf(details.requestingUrl))));
  own.setPermissionCheckHandler((_contents, permission, origin) => isAllowed(permission, originOf(origin)));
  own.setDevicePermissionHandler(() => false);
  // Chromium would download dictionaries from Google.
  own.setSpellCheckerEnabled(false);
  own.on("will-download", (event) => event.preventDefault());
  return own;
}

export function createWindow(preload: string, ownOrigin: () => string | null): BrowserWindow {
  const window = new BrowserWindow({
    title: APP_NAME,
    width: 1360,
    height: 860,
    minWidth: 720,
    minHeight: 480,
    backgroundColor: "#1b1d21",
    webPreferences: {
      preload: path.resolve(preload),
      session: lockedSession(ownOrigin),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false,
    },
  });
  const contents = window.webContents;
  contents.setWindowOpenHandler(({ url }) => {
    openExternally(url);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event) => {
    if (originOf(event.url) === ownOrigin()) return;
    event.preventDefault();
    openExternally(event.url);
  });
  contents.on("will-redirect", (event) => event.preventDefault());
  contents.on("will-attach-webview", (event) => event.preventDefault());
  // Without this, a page with unsaved changes would just refuse to close.
  contents.on("will-prevent-unload", (event) => {
    const choice = dialog.showMessageBoxSync(window, {
      type: "warning",
      message: "There are unsaved changes.",
      detail: "Khula keeps the text and brings it back when you open this folder again. It keeps no copy of files that usually hold passwords or keys.",
      buttons: ["Stay", "Leave without saving"],
      defaultId: 0,
      cancelId: 0,
    });
    if (choice === 1) event.preventDefault();
  });
  return window;
}
