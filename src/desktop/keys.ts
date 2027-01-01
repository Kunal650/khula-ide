import { readFile } from "node:fs/promises";
import { safeStorage } from "electron";
import type { SecretId, StoredKeys } from "../core/secrets.ts";
import { writeAtomic } from "../core/workspace/atomic.ts";

const isSecretId = (id: string): id is SecretId => id === "anthropic" || id === "openai-compatible" || id.startsWith("mcp:") || id.startsWith("server:") || id.startsWith("agent:");

/** Provider keys and secrets of MCP servers and outside agents in a file, encrypted with a key that the operating system keeps. */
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
    for (const [id, encrypted] of await this.#read()) {
      try {
        const { result } = await safeStorage.decryptStringAsync(Buffer.from(encrypted, "base64"));
        keys[id] = result;
      } catch {
        console.error(`The stored key ${id} could not be decrypted. Enter it again.`);
      }
    }
    return keys;
  }

  /** "" removes the key. Resolves to whether keys are being kept. */
  save(id: SecretId, value: string): Promise<boolean> {
    const result = this.#queue.then(async () => {
      const kept = await this.canPersist();
      const all = await this.#read();
      if (!value) {
        // Also when nothing new can be stored, so that a removed key is really gone.
        if (all.delete(id)) await this.#write(all);
      } else if (kept) {
        all.set(id, (await safeStorage.encryptStringAsync(value)).toString("base64"));
        await this.#write(all);
      }
      return kept;
    }).catch(() => {
      console.error("The key could not be stored. It is kept until Khula closes.");
      return false;
    });
    this.#queue = result;
    return result;
  }

  #write(all: Map<SecretId, string>): Promise<void> {
    return writeAtomic(this.#path, JSON.stringify(Object.fromEntries(all)), 0o600);
  }

  /** Encrypted values by id. */
  async #read(): Promise<Map<SecretId, string>> {
    try {
      const value = JSON.parse(await readFile(this.#path, "utf8")) as Record<string, unknown>;
      return new Map(Object.entries(value).filter((entry): entry is [SecretId, string] =>
        isSecretId(entry[0]) && typeof entry[1] === "string"));
    } catch {
      return new Map(); // Not there yet, or damaged.
    }
  }
}
