import { onTestFinished } from "vitest";
import type { Client } from "../../src/core/clients.ts";
import { LanguageService, type LanguageServiceOptions } from "../../src/core/lsp/index.ts";
import { PathGuard } from "../../src/core/workspace/paths.ts";
import type { Diagnostic, EventName, Events, LanguageServerId, Position } from "../../src/shared/protocol.ts";

export { put, startCore, tempDir, TestClient, waitFor } from "../workspace/helpers.ts";

/** Longer than any real start on a busy machine. */
export const SLOW = 20_000;

export class FakeClient implements Client {
  readonly events: { event: EventName; data: unknown }[] = [];
  readonly closed = false;
  send<E extends EventName>(event: E, data: Events[E]): void {
    this.events.push({ event, data });
  }
  congested(): boolean {
    return false;
  }
}

/** A service on its own, with everything it told about. */
export function startService(root: string, options: Partial<LanguageServiceOptions> = {}) {
  const diagnostics = new Map<string, Diagnostic[]>();
  const states: string[] = [];
  const messages: string[] = [];
  const guard = new PathGuard(root);
  const service = new LanguageService({
    root,
    normalise: (path) => guard.normalise(path),
    childEnv: () => ({ ...process.env }),
    emit: (event, data) => {
      if (event === "lsp.diagnostics") {
        const { path, items } = data as Events["lsp.diagnostics"];
        diagnostics.set(path, items);
      } else if (event === "lsp.status") {
        const status = data as Events["lsp.status"];
        states.push(`${status.server} ${status.state}`);
        if (status.message) messages.push(status.message);
      }
    },
    ...options,
  });
  onTestFinished(() => service.stop());
  const stateOf = (id: LanguageServerId) => service.status().find((status) => status.server === id)!.state;
  return { service, diagnostics, states, messages, stateOf };
}

/** Where `mark` begins in the text, or ends with `after`. */
export function find(text: string, mark: string, after = false): Position {
  const at = text.indexOf(mark) + (after ? mark.length : 0);
  if (!text.includes(mark)) throw new Error(`No ${mark}`);
  const before = text.slice(0, at).split("\n");
  return { line: before.length, column: before.at(-1)!.length + 1 };
}
