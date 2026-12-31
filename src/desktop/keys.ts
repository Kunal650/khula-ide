import { readFile } from "node:fs/promises";
import { safeStorage } from "electron";
import type { StoredKeys } from "../core/secrets.ts";
import { writeAtomic } from "../core/workspace/atomic.ts";
import type { ProviderId } from "../shared/protocol.ts";

const PROVIDERS: readonly ProviderId[] = ["anthropic", "openai-compatible"];

/** Provider keys in a file, encrypted with a key that the operating system keeps. */
export class KeyFile {
  readonly #path: string;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(path: string) {
    this.#path = path;
  }

  /** False on a Linux system without a keyring, where the encryption would be a sham. */
  async canPersist(): Promise<boolean> {
    if (!await safeStorage.isAsyncEncryptionAvailable()) return false;
    if (process.platform !== "linux") return true;
    if (["basic_text", "unknown"].includes(safeStorage.getSelectedStorageBackend())) return false;
    // Chromium marks text with "v10" when it fell back to a password that is
    // the same on every computer, because the keyring did not answer.
    const probe = await safeStorage.encryptStringAsync("probe");
    return probe.subarray(0, 3).toString("latin1") !== "v10";
  }

  async load(): Promise<StoredKeys> {
    if (!await this.canPersist()) return {};
    const keys: StoredKeys = {};
    for (const [provider, encrypted] of Object.entries(await this.#read())) {
      try {
        const { result } = await safeStorage.decryptStringAsync(Buffer.from(encrypted, "base64"));
        keys[provider as ProviderId] = result;
      } catch {
        console.error(`The stored key for ${provider} could not be decrypted. Enter it again.`);
      }
    }
    return keys;
  }

  /** "" removes the key. Resolves to whether keys are being kept. */
  save(provider: ProviderId, key: string): Promise<boolean> {
    const result = this.#queue.then(async () => {
      if (!await this.canPersist()) return false;
      const all = await this.#read();
      if (key) all[provider] = (await safeStorage.encryptStringAsync(key)).toString("base64");
      else delete all[provider];
      await writeAtomic(this.#path, JSON.stringify(all), 0o600);
      return true;
    }).catch(() => {
      console.error("The key could not be stored. It is kept until Khula closes.");
      return false;
    });
    this.#queue = result;
    return result;
  }

  async #read(): Promise<StoredKeys> {
    try {
      const value = JSON.parse(await readFile(this.#path, "utf8")) as Record<string, unknown>;
      return Object.fromEntries(PROVIDERS.flatMap((p) => (typeof value[p] === "string" ? [[p, value[p]]] : [])));
    } catch {
      return {}; // Not there yet, or damaged.
    }
  }
}
