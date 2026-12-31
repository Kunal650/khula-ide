import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("khulaDesktop", {
  /** Shows the system's folder dialog. Null when it was cancelled. */
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke("khula:pick-folder"),
});
