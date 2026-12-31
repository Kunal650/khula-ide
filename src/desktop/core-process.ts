import { type UtilityProcess, utilityProcess } from "electron";
import type { FromCore, ToCore } from "../core/parent.ts";
import type { KeyFile } from "./keys.ts";

export type CoreAddress = Omit<Extract<FromCore, { type: "ready" }>, "type">;

/** Runs the core in a process of its own, so that its work never blocks the window. */
export class CoreProcess {
  readonly #entry: string;
  readonly #keys: KeyFile;
  readonly #onCrash: () => void;
  #child: UtilityProcess | null = null;
  #stopping = false;
  #address: CoreAddress | null = null;
  #folder: string | null;

  constructor(options: { entry: string; keys: KeyFile; folder: string | null; onCrash: () => void }) {
    this.#entry = options.entry;
    this.#keys = options.keys;
    this.#folder = options.folder;
    this.#onCrash = options.onCrash;
  }

  get address(): CoreAddress | null {
    return this.#address;
  }

  /** Starts the core, or restarts it with the same address and project. */
  async start(): Promise<CoreAddress> {
    const init: ToCore = {
      type: "init",
      keys: await this.#keys.load(),
      canPersist: await this.#keys.canPersist(),
      folder: this.#folder,
      resume: this.#address && { port: this.#address.port, token: this.#address.token },
    };
    const child = utilityProcess.fork(this.#entry, [], { serviceName: "Khula core", stdio: "inherit" });
    this.#child = child;
    return new Promise((resolve, reject) => {
      let ready = false;
      child.on("message", (message: FromCore) => {
        if (message.type === "ready") {
          const { type: _, ...address } = message;
          this.#address = address;
          ready = true;
          resolve(address);
        } else if (message.type === "project") {
          this.#folder = message.root;
        } else {
          void this.#keys.save(message.provider, message.key).then((persisted) =>
            this.#send({ type: "key-saved", request: message.request, persisted }));
        }
      });
      child.on("exit", (code) => {
        this.#child = null;
        if (!ready) reject(new Error(`The core process ended while starting (code ${code}).`));
        else if (!this.#stopping) this.#onCrash();
      });
      this.#send(init);
    });
  }

  /** Lets the core end its commands and terminals, but not for longer than a few seconds. */
  async stop(): Promise<void> {
    const child = this.#child;
    this.#stopping = true;
    if (!child) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => child.kill(), 5_000);
      child.on("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      this.#send({ type: "shutdown" });
    });
  }

  #send(message: ToCore): void {
    this.#child?.postMessage(message);
  }
}
