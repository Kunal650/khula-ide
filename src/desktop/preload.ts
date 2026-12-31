import { contextBridge, ipcRenderer } from "electron";

import type { UpdateAnswer } from "./update.ts";

contextBridge.exposeInMainWorld("khulaDesktop", {
  /** Shows the system's folder dialog. Null when it was cancelled. */
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke("khula:pick-folder"),
  /** A system notification, when the window is not in front. The words are chosen in the main process. */
  notify: (occasion: "approval" | "finished"): Promise<void> => ipcRenderer.invoke("khula:notify", occasion),
  version: (): Promise<string> => ipcRenderer.invoke("khula:version"),
  /** Asks GitHub for a newer release. */
  checkUpdate: (): Promise<UpdateAnswer> => ipcRenderer.invoke("khula:update-check"),
  /** Downloads and checks what the last check found. Answers with what is left to do. */
  installUpdate: (): Promise<string> => ipcRenderer.invoke("khula:update-install"),
});
