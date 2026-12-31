/** Finds out, without a paid request, whether a model can be used, and says in plain words what is wrong. */
import type { ModelCheck, ModelConfig } from "../../shared/protocol.ts";
import { publicUrl } from "./errors.ts";
import { createProvider } from "./index.ts";
import { MAX_LISTED, ProviderError } from "./types.ts";

export async function checkModel(config: ModelConfig, key: string | undefined): Promise<ModelCheck> {
  let ids: string[];
  try {
    ids = await createProvider(config, key).models();
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    return explain(error, config, key !== undefined);
  }
  if (ids.length === 0) {
    return { result: "unknown", message: "The server answered but named no models, so the model name could not be checked." };
  }
  // Ollama lists "qwen3" as "qwen3:latest", and Anthropic lists names with their date.
  if (ids.some((id) => id === config.model || id === `${config.model}:latest` || (id.startsWith(`${config.model}-`) && /^\d{8}$/.test(id.slice(config.model.length + 1))))) {
    return { result: "ok", message: "The server answers and has this model." };
  }
  if (ids.length >= MAX_LISTED) return { result: "unknown", message: "The server answers, but its list of models is too long to find this one." };
  const similar = closest(config.model, ids);
  return {
    result: "failed",
    message: `The server answers, but it has no model named "${config.model}".${similar.length ? ` It has: ${similar.join(", ")}.` : ""}`,
  };
}

function explain(error: ProviderError, config: ModelConfig, hasKey: boolean): ModelCheck {
  const failed = (message: string): ModelCheck => ({ result: "failed", message });
  const where = config.provider === "anthropic" ? "Anthropic" : `The server at ${publicUrl(config.baseUrl ?? "https://api.openai.com/v1")}`;
  // Gemini answers a wrong key with "bad request".
  if (error.kind === "bad-key" || (error.kind === "bad-request" && /api[ _-]?key/i.test(error.message))) {
    return failed(hasKey
      ? `${where} does not accept the saved API key. Copy the key again and save it below.`
      : `${where} asks for an API key. Enter it below.`);
  }
  if (error.kind === "missing-key") return failed("There is no API key yet. Enter it below.");
  if (error.kind === "retry") return failed(`${where} answers, but not like a model server. Check the address: it usually ends in /v1.`);
  if (error.kind === "bad-request" && config.provider !== "anthropic") {
    const { pathname } = new URL(config.baseUrl ?? "https://api.openai.com/v1");
    if (!/\/v\d/.test(pathname)) return failed(`${where} does not know this address. It usually ends in /v1.`);
    return { result: "unknown", message: `${where} answers but does not list its models, so the name could not be checked. If messages fail, check the address first.` };
  }
  if (error.kind === "rate-limit" || error.kind === "server") return { result: "unknown", message: error.message };
  return failed(error.message);
}

/** Up to three names that share the most parts with the one that was typed. */
function closest(name: string, ids: string[]): string[] {
  const parts = (text: string) => new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  const wanted = parts(name);
  return ids
    .map((id) => ({ id, shared: [...parts(id)].filter((part) => wanted.has(part)).length }))
    .filter(({ shared }) => shared > 0)
    .sort((a, b) => b.shared - a.shared || a.id.length - b.id.length)
    .slice(0, 3)
    .map(({ id }) => id);
}
