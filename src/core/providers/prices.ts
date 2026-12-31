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

/** One price list for each server that has its own. The same model name elsewhere may cost something else. */
const HOSTED: Record<string, { prices: Record<string, Price>; cacheWrite: number; long?: { above: number; factors: Price; only?: RegExp } }> = {
  // https://developers.openai.com/api/docs/pricing
  "api.openai.com": {
    prices: {
      "gpt-6.3-astra": [8, 40, 0.4],
      "gpt-6.2-sol": [2, 10, 0.1],
      "gpt-6.1-terra": [1, 5, 0.05],
      "gpt-6-luna": [0.1, 0.5, 0.01],
    },
    cacheWrite: 1.25,
    long: { above: 272_000, factors: [2, 1.5, 2] },
  },
  // https://ai.google.dev/gemini-api/docs/pricing
  "generativelanguage.googleapis.com": {
    prices: {
      "gemini-4-carbon": [4, 20, 0.2],
      "gemini-4-neon": [3, 15, 0.15],
      "gemini-4-hydrogen": [1.5, 7.5, 0.075],
      "gemini-helium": [1.5, 7.5, 0.075],
      // Prices from 1 January 2027. They were half of this before.
      "gemini-3.8-flash": [1.5, 7.5, 0.15],
      "gemini-3.6-flash": [1.5, 7.5, 0.15],
      "gemini-3.1-pro-preview": [2, 12, 0.2],
      "gemini-3-flash-preview": [0.5, 3, 0.05],
      "gemini-3.5-flash-lite": [0.3, 2.5, 0.03],
      "gemini-3.1-flash-lite": [0.25, 1.5, 0.025],
      "gemini-2.5-flash-lite": [0.1, 0.4, 0.01],
    },
    cacheWrite: 1,
    long: { above: 200_000, factors: [2, 1.5, 2], only: /^gemini-3\.1-pro/ },
  },
};

export function hostedCostUsd(host: string, model: string, u: TokenUsage): number | null {
  const list = Object.hasOwn(HOSTED, host) ? HOSTED[host] : undefined;
  const name = model.replace(/^models\//, "").replace(/-\d{4}-\d{2}-\d{2}$/, "");
  const price = list && Object.hasOwn(list.prices, name) ? list.prices[name] : undefined;
  if (!list || !price) return null;
  const { long } = list;
  const isLong = long && (!long.only || long.only.test(name)) && u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens > long.above;
  const [input, output, cacheRead] = price.map((dollars, i) => dollars * (isLong ? long.factors[i]! : 1)) as Price;
  return (u.inputTokens * input + u.cacheWriteTokens * input * list.cacheWrite + u.cacheReadTokens * cacheRead + u.outputTokens * output) / 1e6;
}
