import type { EventName, Events } from "../shared/protocol.ts";
import type { Emit } from "./interfaces.ts";

/** One connected window. */
export interface Client {
  send<E extends EventName>(event: E, data: Events[E]): void;
  /** True while a lot of sent data has not been read yet. */
  congested(): boolean;
  readonly closed: boolean;
}

export class ClientHub {
  readonly clients = new Set<Client>();

  readonly emit: Emit = (event, data) => {
    for (const client of this.clients) client.send(event, data);
  };
}
