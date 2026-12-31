import type { ProviderId } from "../shared/protocol.ts";
import type { Secrets } from "./interfaces.ts";

export type StoredKeys = Partial<Record<ProviderId, string>>;
/** Saves one key outside the core ("" removes it). Resolves to whether it is kept. */
export type PersistKey = (provider: ProviderId, key: string) => Promise<boolean>;

const VARIABLES: Record<ProviderId, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  "openai-compatible": "OPENAI_API_KEY",
};
const PROVIDERS = Object.keys(VARIABLES) as ProviderId[];

/** Holds the provider keys in memory. A key that was entered wins over the environment. */
export class KeyRing implements Secrets {
  readonly #environment: StoredKeys = {};
  readonly #entered: StoredKeys;
  readonly #persist: PersistKey | null;
  #persisted: boolean;

  /** `persist` is null in browser mode, where keys live as long as the process. */
  constructor(options: { env?: NodeJS.ProcessEnv; stored?: StoredKeys; persist?: PersistKey | null } = {}) {
    for (const provider of PROVIDERS) {
      const value = options.env?.[VARIABLES[provider]]?.trim();
      if (value) this.#environment[provider] = value;
    }
    this.#entered = { ...options.stored };
    this.#persist = options.persist ?? null;
    this.#persisted = this.#persist !== null;
  }

  get persisted(): boolean {
    return this.#persisted;
  }

  get(provider: ProviderId): string | undefined {
    return this.#entered[provider] ?? this.#environment[provider];
  }

  async set(provider: ProviderId, key: string): Promise<void> {
    if (key) this.#entered[provider] = key;
    else delete this.#entered[provider];
    if (this.#persist) this.#persisted = await this.#persist(provider, key);
  }

  hasKey(): Record<ProviderId, boolean> {
    return {
      anthropic: this.get("anthropic") !== undefined,
      "openai-compatible": this.get("openai-compatible") !== undefined,
    };
  }

  /** Takes keys out of text that is about to be shown or logged. */
  redact(text: string): string {
    for (const provider of PROVIDERS) {
      for (const key of [this.#entered[provider], this.#environment[provider]]) {
        if (key && key.length >= 8) text = text.replaceAll(key, "[key removed]");
      }
    }
    return text;
  }
}
