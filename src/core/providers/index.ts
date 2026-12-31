import { createAnthropicProvider } from "./anthropic.ts";
import { createOpenAiProvider } from "./openai.ts";
import type { ProviderFactory } from "./types.ts";

export const createProvider: ProviderFactory = (config, key) =>
  config.provider === "anthropic"
    ? createAnthropicProvider({ model: config.model, key })
    : createOpenAiProvider({
        model: config.model,
        key,
        ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      });
