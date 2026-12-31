/** New versions. Khula asks GitHub only when told to, once or at every start. */
import { fill, h, uid } from "../lib/dom.ts";
import { preferences, setPreference } from "../lib/preferences.ts";
import { toast } from "../parts/toast.ts";
import { outcome } from "./form.ts";

/** Null in a browser, where Khula is updated the way it was installed. */
export function updateSection(): HTMLElement | null {
  const desktop = window.khulaDesktop;
  if (!desktop?.checkUpdate || !desktop.installUpdate) return null;
  const { checkUpdate, installUpdate } = desktop;
  const now = h("p", { class: "hint-text" });
  void desktop.version?.().then((version) => { now.textContent = `This is Khula ${version}.`; }, () => {});
  const found = h("div", { class: "row" });
  const status = outcome("Asking GitHub\u2026");
  const install = outcome("Downloading\u2026 You can go on working.");
  const check = (): void => {
    fill(found);
    let answer = "";
    void status.run(async () => {
      const { next } = await checkUpdate();
      answer = next ? `Khula ${next.version} is available.` : "You have the newest version.";
      if (!next) return;
      const button = h("button", { type: "button", class: "button button-primary", onclick: async () => {
        button.disabled = true;
        let left = "";
        await install.run(async () => { left = await installUpdate(); }, () => left);
        button.disabled = false;
      } }, `Download and install${next.megabytes ? ` (${next.megabytes} MB)` : ""}`);
      fill(found, next.megabytes ? button : null, h("a", { href: next.page, target: "_blank", rel: "noreferrer" }, "What is new"), install.element);
    }, () => answer);
  };
  const box = h("input", { type: "checkbox", id: uid("updates"), checked: preferences().checkUpdates, onchange: () => setPreference("checkUpdates", box.checked) });
  return h("section", { class: "settings-section" }, h("h3", null, "Updates"), now,
    h("div", { class: "row" }, h("button", { type: "button", class: "button", onclick: check }, "Look for a new version"), status.element), found,
    h("div", { class: "check" }, box, h("label", { for: box.id }, "Look for a new version whenever Khula starts"),
      h("p", { class: "hint-text" }, "Khula then asks GitHub for its list of releases. GitHub sees your internet address, as with any visit, and nothing else.")));
}

export async function checkAtStart(): Promise<void> {
  if (!preferences().checkUpdates) return;
  try {
    const answer = await window.khulaDesktop?.checkUpdate?.();
    if (answer?.next) toast(`Khula ${answer.next.version} is available. Settings, under Updates, can install it.`);
  } catch { /* Offline, for example. It is tried again at the next start. */ }
}
