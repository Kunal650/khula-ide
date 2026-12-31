/** Screen reader announcements through two live regions. */
import { h } from "../lib/dom.ts";

const polite = h("div", { class: "sr-only", role: "status", "aria-live": "polite", id: "live-polite" });
const urgent = h("div", { class: "sr-only", role: "alert", "aria-live": "assertive", id: "live-urgent" });

export function mountLiveRegions(): void {
  document.body.append(polite, urgent);
}

function say(region: HTMLElement, text: string): void {
  const line = h("p", null, text);
  region.append(line);
  // Leave it long enough to be read, then clear so the page does not collect old text.
  setTimeout(() => line.remove(), 10_000);
}

export const announce = (text: string): void => say(polite, text);
export const announceUrgent = (text: string): void => say(urgent, text);
