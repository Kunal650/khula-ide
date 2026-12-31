/** Switches between the saved models from the chat. */
import { sameModel, serverOf } from "../../shared/models.ts";
import type { ModelConfig } from "../../shared/protocol.ts";
import { rpc } from "../lib/rpc.ts";
import { openMenu } from "../parts/menu.ts";
import { toast, toastError } from "../parts/toast.ts";
import { store, transcript } from "../state.ts";
import { openSettings } from "./settings.ts";

/** Who gets the conversation, in few words. */
export const placeOf = (model: ModelConfig): string =>
  model.provider === "anthropic" ? "Anthropic" : (serverOf(model) ?? "").replace(/^https?:\/\//, "");

async function use(model: ModelConfig): Promise<void> {
  const before = store.state.settings?.model;
  try {
    store.set({ settings: await rpc.call("settings.setModel", model) });
  } catch (error) {
    return toastError(error);
  }
  const elsewhere = before && serverOf(before) !== serverOf(model) && transcript.items.length > 0;
  toast(elsewhere
    ? `${model.model} is in use. This conversation goes to ${placeOf(model)} with the next request.`
    : `${model.model} is in use from the next request on.`);
}

export function chooseModel(from: HTMLElement): void {
  const { settings } = store.state;
  if (!settings) return;
  const { left, top } = from.getBoundingClientRect();
  openMenu([
    ...settings.savedModels.map((model) => {
      const checked = sameModel(model, settings.model);
      return { label: model.model, detail: placeOf(model), checked, run: () => { if (!checked) void use(model); } };
    }),
    { label: "Add or change models\u2026", run: openSettings },
  ], { x: left, y: top, above: true }, "Models");
}
