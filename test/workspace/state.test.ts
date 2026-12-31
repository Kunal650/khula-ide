import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { childEnv } from "../../src/core/child-env.ts";
import { KeyRing } from "../../src/core/secrets.ts";
import { DEFAULT_MODEL, StateStore } from "../../src/core/state.ts";
import { whileInUse } from "../../src/core/workspace/atomic.ts";
import { tempDir } from "./helpers.ts";

test("child processes do not get keys or Khula's variables", () => {
  const env = childEnv({ PATH: "/bin", ANTHROPIC_API_KEY: "a", openai_api_key: "b", KHULA_PORT: "1", KHULA_DATA_DIR: "x", HOME: "/h" });
  expect(env).toEqual({ PATH: "/bin", HOME: "/h" });
});

test("projects are untrusted until the user says otherwise", async () => {
  const dir = path.join(tempDir(), "deep/data");
  const store = await StateStore.open(dir);
  // On Windows the folder is in the user's profile, which is closed to others.
  const mode = (file: string) => (process.platform === "win32" ? null : statSync(file).mode & 0o777);
  expect(mode(dir) ?? 0o700).toBe(0o700);
  expect(store.model).toEqual(DEFAULT_MODEL);
  expect(store.project("/p")).toEqual({ trusted: false, rules: { allow: [], deny: [] } });
  await store.updateProject("/p", (record) => ({ ...record, trusted: true }));
  expect(mode(path.join(dir, "projects.json")) ?? 0o600).toBe(0o600);
  const again = await StateStore.open(dir);
  expect(again.project("/p").trusted).toBe(true);
  expect(again.project("/p/sub").trusted).toBe(false);

  // Two processes with the same data folder keep each other's changes.
  await store.updateProject("/q", (record) => ({ ...record, trusted: true }));
  await again.updateProject("/r", (record) => ({ ...record, trusted: true }));
  expect(Object.keys(JSON.parse(readFileSync(path.join(dir, "projects.json"), "utf8")))).toEqual(["/p", "/q", "/r"]);
});

test("recent folders outlive a restart, the newest first", async () => {
  const dir = tempDir();
  const store = await StateStore.open(dir);
  expect(await store.recentFolders()).toEqual([]);
  for (let i = 0; i < 10; i++) await store.addRecentFolder(`/p${i}`);
  await store.addRecentFolder("/p5");
  const again = await StateStore.open(dir);
  expect(await again.recentFolders()).toEqual(["/p5", "/p9", "/p8", "/p7", "/p6", "/p4", "/p3", "/p2"]);
  await again.forgetRecentFolder("/p9");
  expect((await store.recentFolders()).slice(0, 2)).toEqual(["/p5", "/p8"]);
});

test("the window's memory outlives a restart and stays small", async () => {
  const dir = tempDir();
  const store = await StateStore.open(dir);
  await store.saveWindowMemory("theme", "light");
  for (let i = 0; i < 205; i++) await store.saveWindowMemory(`tabs:/p${i}`, { files: [] });
  await store.saveWindowMemory("theme", "dark");
  await store.saveWindowMemory("tabs:/p204", null);
  const memory = await (await StateStore.open(dir)).windowMemory();
  expect(memory.theme).toBe("dark");
  expect(memory).not.toHaveProperty("tabs:/p204");
  expect(memory).not.toHaveProperty("tabs:/p0");
  expect(Object.keys(memory).length).toBe(199);
});

test("a damaged file is kept aside and grants nothing", async () => {
  const dir = tempDir({ "projects.json": `{"/p":{"trusted":"yes"}}`, "settings.json": "{" });
  const store = await StateStore.open(dir);
  expect(store.project("/p").trusted).toBe(false);
  expect(existsSync(path.join(dir, "projects.json.damaged"))).toBe(true);
  writeFileSync(path.join(dir, "x"), "");
  await store.setModel({ provider: "openai-compatible", model: "m", baseUrl: "http://localhost:11434/v1" });
  expect((await StateStore.open(dir)).model.model).toBe("m");
});

test("an entered key wins over the environment, and removing it goes back", async () => {
  const saved: unknown[] = [];
  const keys = new KeyRing({ env: { ANTHROPIC_API_KEY: "from-environment" }, persist: async (...args) => saved.push(args) > 1 });
  expect(keys.get("anthropic")).toBe("from-environment");
  expect(keys.persisted).toBe(true);
  await keys.set("anthropic", "entered-key");
  expect(keys.persisted).toBe(false); // The app said that it could not store it.
  expect(keys.get("anthropic")).toBe("entered-key");
  expect(keys.redact("bad key entered-key, from-environment")).toBe("bad key [key removed], [key removed]");
  await keys.set("anthropic", "");
  expect(keys.get("anthropic")).toBe("from-environment");
  expect(saved).toEqual([["anthropic", "entered-key"], ["anthropic", ""]]);
  expect(new KeyRing().persisted).toBe(false);
});

test("on Windows, replacing a file that is in use for a moment is tried again", async () => {
  let calls = 0;
  const busy = (times: number, code = "EPERM") => async () => {
    if (calls++ < times) throw Object.assign(new Error(code), { code });
    return "done";
  };
  expect(await whileInUse(busy(3), "win32")).toBe("done");
  expect(calls).toBe(4);
  calls = 0;
  await expect(whileInUse(busy(1, "ENOSPC"), "win32")).rejects.toThrow("ENOSPC");
  await expect(whileInUse(busy(9), "linux")).rejects.toThrow("EPERM");
  expect(calls).toBe(2);
  await expect(whileInUse(busy(99), "win32")).rejects.toThrow("EPERM"); // A real missing permission.
});
