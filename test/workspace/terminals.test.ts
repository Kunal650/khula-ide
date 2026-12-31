import { expect, test, vi } from "vitest";
import type { Client } from "../../src/core/clients.ts";
import { Terminals } from "../../src/core/workspace/terminals.ts";

const pty = vi.hoisted(() => ({ onData: vi.fn(), onExit: vi.fn(), resume: vi.fn(), pause: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn() }));
vi.mock("node-pty", () => ({ spawn: () => pty }));

test("a terminal is ended once and not touched again: node-pty would crash on Windows", async () => {
  const owner = { closed: false, send: vi.fn(), congested: () => false } as unknown as Client;
  const terminals = new Terminals(() => ({}));
  const { id } = await terminals.create(owner, "/", 80, 24, () => true);
  terminals.resize(owner, id, 90, 30);
  terminals.killAll(owner); // The window closes, and then Khula ends.
  terminals.killAll();
  expect(() => terminals.close(owner, id)).toThrow("closed");
  expect(() => terminals.resize(owner, id, 80, 24)).toThrow("closed");
  expect(() => terminals.write(owner, id, "x")).toThrow("closed");
  expect(pty.kill).toHaveBeenCalledTimes(1);
  expect(pty.resize).toHaveBeenCalledTimes(1);

  pty.onExit.mock.calls[0]![0]({ exitCode: 0 });
  expect(owner.send).toHaveBeenCalledWith("terminal.exit", { id, code: 0 });
});
