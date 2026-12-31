import type { ModelConfig } from "./protocol.ts";

const OPENAI = "https://api.openai.com/v1";

/** "https://host:port" of the server that gets the requests. A key belongs to exactly one. */
export function serverOf(config: Pick<ModelConfig, "provider" | "baseUrl">): string | null {
  if (config.provider === "anthropic") return "https://api.anthropic.com";
  const address = config.baseUrl?.trim() || OPENAI;
  if (!URL.canParse(address)) return null;
  const { protocol, origin } = new URL(address);
  return protocol === "https:" || protocol === "http:" ? origin : null;
}

export const sameModel = (a: ModelConfig, b: ModelConfig): boolean =>
  a.provider === b.provider && a.model === b.model && (a.baseUrl ?? "") === (b.baseUrl ?? "");
