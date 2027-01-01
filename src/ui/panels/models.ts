/** Switches between the saved models from the chat. */
import { sameModel, serverOf } from "../../shared/models.ts";
import type { ModelConfig } from "../../shared/protocol.ts";
import { rpc } from "../lib/rpc.ts";
import { openMenu } from "../parts/menu.ts";
import { toast, toastError } from "../parts/toast.ts";
import { newSession } from "../session.ts";
import { currentAgent, store, transcript } from "../state.ts";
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

/** Khula's own agent, with this model. */
async function useOwn(model: ModelConfig, isSet: boolean): Promise<void> {
  if (currentAgent() !== null) newSession(null);
  if (!isSet) await use(model);
}

function useOutside(name: string): void {
  if (store.state.project && !store.state.project.trusted) return toast("Other agents run only in folders that you trust.", "error");
  newSession(name);
  toast(`The next message starts a session with ${name}.`);
}

export function chooseModel(from: HTMLElement): void {
  const { settings } = store.state;
  if (!settings) return;
  const agent = currentAgent();
  const { left, top } = from.getBoundingClientRect();
  openMenu([
    ...settings.savedModels.map((model) => {
      const isSet = sameModel(model, settings.model);
      const checked = isSet && agent === null;
      return { label: model.model, detail: placeOf(model), checked, run: () => { if (!checked) void useOwn(model, isSet); } };
    }),
    ...settings.outsideAgents.map(({ config: { name } }) => ({ label: name, detail: "Another agent, in a new session", checked: name === agent, run: () => { if (name !== agent) useOutside(name); } })),
    { label: "Add or change models\u2026", run: openSettings },
  ], { x: left, y: top, above: true }, settings.outsideAgents.length ? "Models and agents" : "Models");
}
