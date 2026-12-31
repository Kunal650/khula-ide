/** Tells the person about the agent while they look at another window. */
import { preferences } from "./preferences.ts";

/** The words are Khula's own: nothing that a project or a model wrote goes to the system. */
export type Occasion = "approval" | "finished";
const TEXTS: Record<Occasion, string> = {
  approval: "The agent needs your answer to go on.",
  finished: "The agent has finished.",
};

export function notify(occasion: Occasion): void {
  if (!preferences().notify || document.hasFocus()) return;
  if (window.khulaDesktop?.notify) return void window.khulaDesktop.notify(occasion).catch(() => {});
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const shown = new Notification("Khula", { body: TEXTS[occasion], tag: "khula" });
  shown.onclick = () => { window.focus(); shown.close(); };
}

/** A browser wants to ask first, and only right after a click. */
export async function allowNotifications(): Promise<boolean> {
  if (window.khulaDesktop?.notify) return true;
  if (!("Notification" in window)) return false;
  return await Notification.requestPermission() === "granted";
}
