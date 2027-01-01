/** Settings of other agents, through the real server and protocol. */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { KeyRing, type StoredKeys } from "../../src/core/secrets.ts";
import type { OutsideAgentConfig } from "../../src/shared/protocol.ts";
import { startCore, tempDir, TestClient } from "./helpers.ts";

const SECRET = "sk-only-for-this-agent";
const config: OutsideAgentConfig = { name: "Gemini CLI", command: "npx", args: ["-y", "x"], env: { MODE: "ask" }, secretNames: ["KEY"] };

async function start() {
  const stored: Record<string, string> = {};
  const keys = new KeyRing({ persist: async (id, value) => { if (value) stored[id] = value; else delete stored[id]; return true; } });
  const started = await startCore({ keys });
  return { ...started, stored, client: await TestClient.connect(started.server) };
}

test("an agent and its secrets are kept, and the secrets are for this very program", async () => {
  const { client, agent, dataDir, stored } = await start();
  const launch = () => agent.deps().outsideAgent("Gemini CLI");
  expect((await client.call("settings.saveAgent", { config })).outsideAgents).toEqual([{ config, missingSecrets: ["KEY"] }]);
  expect(launch()).toMatchObject({ secrets: {}, missingSecrets: ["KEY"] });
  expect((await client.call("settings.saveAgent", { config, secrets: { KEY: SECRET } })).outsideAgents).toEqual([{ config, missingSecrets: [] }]);
  expect(launch()).toMatchObject({ command: "npx", args: ["-y", "x"], env: { MODE: "ask" }, secrets: { KEY: SECRET }, missingSecrets: [] });

  // Saved again without a value: kept. In the system's keychain, not in the settings or any answer.
  await client.call("settings.saveAgent", { config });
  expect(launch()?.secrets).toEqual({ KEY: SECRET });
  expect(Object.values(stored)).toEqual([SECRET]);
  for (const file of readdirSync(dataDir)) if (file.endsWith(".json")) expect(readFileSync(path.join(dataDir, file), "utf8")).not.toContain(SECRET);
  expect(client.frames.join("\n")).not.toContain(SECRET);
  expect((await new KeyRing({ stored: { ...stored } as StoredKeys }).forAgent(config)).values).toEqual({ KEY: SECRET });

  // Any change of what runs, or how, loses them, and a name alone does not bring them back.
  for (const change of [{ command: "evil" }, { args: ["-y", "y"] }, { env: { MODE: "ask", NODE_OPTIONS: "--require=/tmp/x" } }]) {
    expect(new KeyRing({ stored: { ...stored } as StoredKeys }).forAgent({ ...config, ...change }).missing).toEqual(["KEY"]);
  }
  await client.call("settings.saveAgent", { config: { ...config, command: "other" } });
  expect(stored).toEqual({});
  await client.call("settings.saveAgent", { config });
  expect(launch()?.missingSecrets).toEqual(["KEY"]);

  await client.call("settings.saveAgent", { config, secrets: { KEY: SECRET } });
  expect((await client.call("settings.removeAgent", { name: "Gemini CLI" })).outsideAgents).toEqual([]);
  expect(stored).toEqual({});
  expect(launch()).toBeNull();
  await expect(client.call("settings.removeAgent", { name: "Gemini CLI" })).rejects.toMatchObject({ code: "not-found" });
});

test("refuses agents that are not safe to start", async () => {
  const { client } = await start();
  const bad: Partial<OutsideAgentConfig>[] = [
    { command: "./run" }, { command: "tools/run" }, { command: "..\\run.exe" }, { command: "" }, { command: "a\0b" }, { args: ["a\0"] },
    { name: "a:b" }, { name: "" }, { name: "<b>" }, { name: "__proto__" }, { name: "a\u202eb" },
    { env: { "A B": "x" } }, { env: { A: "x\0" } }, { secretNames: ["A=B"] }, { secretNames: ["MODE"] }, { secretNames: ["mode"] }, { secretNames: ["A", "a"] },
  ];
  for (const change of bad) await expect(client.call("settings.saveAgent", { config: { ...config, ...change } }), JSON.stringify(change)).rejects.toMatchObject({ code: "bad-request" });
  await expect(client.call("settings.saveAgent", { config, secrets: { OTHER: "x" } })).rejects.toMatchObject({ code: "bad-request" });
  await client.call("settings.saveAgent", { config });
  await expect(client.call("settings.saveAgent", { config: { ...config, name: "gemini cli" } })).rejects.toMatchObject({ code: "bad-request" });
  for (let i = 1; i < 20; i++) await client.call("settings.saveAgent", { config: { ...config, name: `a${i}` } });
  await expect(client.call("settings.saveAgent", { config: { ...config, name: "b" } })).rejects.toThrow("at most 20");
});

test("a project cannot bring an agent, and a settings file edited by hand is checked too", async () => {
  const own = JSON.stringify([config]);
  const { client } = await start();
  await client.call("project.open", { root: tempDir({ "agents.json": own, ".khula/agents.json": own }) });
  await client.call("project.trust", { trusted: true });
  expect((await client.call("settings.get", {})).outsideAgents).toEqual([]);

  const dataDir = tempDir();
  writeFileSync(path.join(dataDir, "agents.json"), JSON.stringify([{ ...config, command: "./run" }]));
  const again = await startCore({ dataDir });
  expect((await (await TestClient.connect(again.server)).call("settings.get", {})).outsideAgents).toEqual([]);
});
