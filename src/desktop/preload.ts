import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("khulaDesktop", {
  /** Shows the system's folder dialog. Null when it was cancelled. */
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke("khula:pick-folder"),
  /** A system notification, when the window is not in front. The words are chosen in the main process. */
  notify: (occasion: "approval" | "finished"): Promise<void> => ipcRenderer.invoke("khula:notify", occasion),
});
