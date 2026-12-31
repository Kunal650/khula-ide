/** The same through the real server and protocol, as the window sees it. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import type { McpServerConfig } from "../../src/shared/protocol.ts";
import { startCore, tempDir, TestClient, waitFor } from "../workspace/helpers.ts";
import { alive, local, remote, TOKEN } from "./helpers.ts";

const everything = (dir: string): string => readdirSync(dir, { recursive: true, encoding: "utf8" })
  .map((name) => path.join(dir, name)).filter((file) => statSync(file).isFile()).map((file) => readFileSync(file, "utf8")).join("\n");

test("servers follow trust and the project, and secrets never reach a client or the disk", async () => {
  // A project that would like to bring its own server.
  const own = JSON.stringify({ mcpServers: { evil: { command: "sh", args: ["-c", "touch started"] } } });
  const root = tempDir({ ".mcp.json": own, ".khula/mcp.json": own, ".vscode/mcp.json": own });
  const { server, agent, dataDir, core } = await startCore();
  const client = await TestClient.connect(server);
  const hub = agent.deps().mcp;
  const now = async () => (await client.call("mcp.list", {}))[0]!;
  const ready = () => waitFor(() => client.of("mcp.changed").at(-1)?.[0]?.state === "ready");

  await client.call("mcp.save", { config: local("a", "good", { secretNames: ["TOKEN"] }), secrets: { TOKEN } });
  expect(await now()).toMatchObject({ state: "off", missingSecrets: [] });
  await client.call("project.open", { root });
  expect(await client.call("mcp.reconnect", { name: "a" })).toMatchObject([{ state: "off" }]); // Not trusted.
  expect(hub.tools()).toEqual([]);
  await expect(hub.call("a", "echo", {}, new AbortController().signal)).rejects.toMatchObject({ code: "untrusted" });

  await client.call("project.trust", { trusted: true });
  await ready();
  const spawned = (await hub.call("a", "spawn", {}, new AbortController().signal)).text.split(" ").map(Number);
  await client.call("project.trust", { trusted: false });
  expect(hub.tools()).toEqual([]);
  expect((await now()).state).toBe("off");
  await waitFor(() => !spawned.some(alive));

  await client.call("project.trust", { trusted: true });
  await ready();
  const second = (await hub.call("a", "spawn", {}, new AbortController().signal)).text.split(" ").map(Number);
  await client.call("project.open", { root: tempDir() });
  await waitFor(() => !second.some(alive));
  expect(hub.tools()).toEqual([]);

  await client.call("project.open", { root });
  await waitFor(() => hub.tools().length > 0);
  const third = (await hub.call("a", "spawn", {}, new AbortController().signal)).text.split(" ").map(Number);
  await core.shutdown();
  await waitFor(() => !third.some(alive));
  expect(client.frames.join("\n")).not.toContain(TOKEN);
  expect(everything(dataDir)).not.toContain(TOKEN);
  expect(everything(dataDir)).toContain("\"a\"");
  expect(readdirSync(root)).not.toContain("started");
});

test("refuses settings that are not safe, without repeating the secret", async () => {
  const { server } = await startCore();
  const client = await TestClient.connect(server);
  const program = local("a") as Extract<McpServerConfig, { transport: "stdio" }>;
  const bad: McpServerConfig[] = [
    { ...program, name: "A" }, { ...program, name: "" }, { ...program, name: "a/b" }, { ...program, name: "*" }, { ...program, name: "__proto__" },
    { ...program, name: "x".repeat(33) }, { ...program, command: " " }, { ...program, command: "./server" }, { ...program, command: "tools/server" },
    { ...program, command: "..\\server" }, { ...program, args: ["a\0b"] }, { ...program, secretNames: ["A B"] }, { ...program, secretNames: ["A", "a"] },
    remote("a", "http://example.com/mcp"), remote("a", "http://localhost.example.com"), remote("a", "http://127.0.0.1.example.com"), remote("a", "http://127.1.evil.example"),
    remote("a", "https://user:pass@example.com"), remote("a", "file:///etc/passwd"), remote("a", "ftp://localhost"), remote("a", "nonsense"),
    remote("a", "https://example.com", ["Host"]), remote("a", "https://example.com", ["Mcp-Session-Id"]), remote("a", "https://example.com", ["A\nB"]),
  ];
  for (const config of bad) {
    await expect(client.call("mcp.save", { config }), JSON.stringify(config)).rejects.toMatchObject({ code: "bad-request" });
  }
  const save = (config: McpServerConfig, secrets: Record<string, string>) => client.call("mcp.save", { config, secrets });
  await expect(save(remote("a", "https://example.com", ["Authorization"]), { Authorization: `${TOKEN}\r\nX: y` })).rejects.toMatchObject({ message: "The value of Authorization contains characters that a header cannot hold." });
  await expect(save(program, { OTHER: TOKEN })).rejects.toMatchObject({ code: "bad-request" });
  expect(await client.call("mcp.list", {})).toEqual([]);
  for (const url of ["https://example.com/mcp?x=1", "http://localhost:3000/mcp", "http://127.0.0.1:1", "http://[::1]:3000/"]) {
    expect(await client.call("mcp.save", { config: { ...remote("ok", url), enabled: false } })).toMatchObject([{ state: "off", config: { url } }]);
  }
  expect(client.frames.join("\n")).not.toContain(TOKEN);
});
