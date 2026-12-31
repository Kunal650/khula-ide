/** US dollars per million tokens: input, output, cache read. Checked December 2026. */
import type { TokenUsage } from "./types.ts";

type Price = [input: number, output: number, cacheRead: number];

const PRICES: Record<string, Price> = {
  "claude-fable-5-2": [8, 40, 0.2],
  "claude-mythos-5-2": [8, 40, 0.2],
  "claude-fable-5-1": [10, 50, 0.25],
  "claude-mythos-5-1": [10, 50, 0.25],
  "claude-fable-5": [10, 50, 1],
  "claude-mythos-5": [10, 50, 1],
  "claude-opus-5-6": [4, 20, 0.2],
  "claude-opus-5-5": [4, 20, 0.2],
  "claude-opus-5": [5, 25, 0.5],
  "claude-opus-4-8": [5, 25, 0.5],
  "claude-opus-4-7": [5, 25, 0.5],
  "claude-opus-4-6": [5, 25, 0.5],
  "claude-opus-4-5": [5, 25, 0.5],
  "claude-sonnet-5-6": [2, 10, 0.1],
  "claude-sonnet-5-5": [2, 10, 0.1],
  "claude-sonnet-5": [2, 10, 0.2],
  "claude-sonnet-4-6": [3, 15, 0.3],
  "claude-haiku-4-5": [1, 5, 0.1],
};
const HAIKU_5_5_SHORT: Price = [0.1, 0.5, 0.01];
const HAIKU_5_5_LONG: Price = [0.5, 2.5, 0.05];

/** Cache writes that live five minutes, the only kind Khula makes. */
const CACHE_WRITE_FACTOR = 1.25;

export function costUsd(model: string, u: TokenUsage): number | null {
  const name = model.replace(/-\d{8}$/, "");
  const prompt = u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
  const price =
    name === "claude-haiku-5-5"
      ? prompt > 100_000 ? HAIKU_5_5_LONG : HAIKU_5_5_SHORT
      : Object.hasOwn(PRICES, name) ? PRICES[name] : undefined;
  if (!price) return null;
  const [input, output, cacheRead] = price;
  return (
    (u.inputTokens * input +
      u.cacheWriteTokens * input * CACHE_WRITE_FACTOR +
      u.cacheReadTokens * cacheRead +
      u.outputTokens * output) / 1e6
  );
}
