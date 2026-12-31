import { createAnthropicProvider } from "./anthropic.ts";
import { createOpenAiProvider } from "./openai.ts";
import type { ModelConfig } from "../../shared/protocol.ts";
import type { ListingProvider } from "./types.ts";

export const createProvider = (config: ModelConfig, key: string | undefined): ListingProvider =>
  config.provider === "anthropic"
    ? createAnthropicProvider({ model: config.model, key })
    : createOpenAiProvider({
        model: config.model,
        key,
        ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      });

/** Models that make pictures, sound or numbers, and cannot hold a conversation. */
const NOT_CHAT = /embed|tts|speech|whisper|transcribe|audio|realtime|-live|image|imagen|dall-e|veo|lyria|sora|moderation|rerank|\baqa\b/i;

/** The models a person can choose from, without those known to be of no use here. */
export async function listModels(config: ModelConfig, key: string | undefined): Promise<string[]> {
  const ids = await createProvider(config, key).models();
  return [...new Set(ids)].filter((id) => !NOT_CHAT.test(id)).sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}
