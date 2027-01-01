import { tooWide } from "../../src/core/project.ts";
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
  expect(store.project("/p")).toEqual({ trusted: false, rules: { allow: [], deny: [] }, hooks: [], sandbox: { on: false, network: false } });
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
  expect(keys.get({ provider: "anthropic" })).toBe("from-environment");
  expect(keys.persisted).toBe(true);
  await keys.set("anthropic", "entered-key");
  expect(keys.persisted).toBe(false); // The app said that it could not store it.
  expect(keys.get({ provider: "anthropic" })).toBe("entered-key");
  expect(keys.redact("bad key entered-key, from-environment")).toBe("bad key [key removed], [key removed]");
  await keys.set("anthropic", "");
  expect(keys.get({ provider: "anthropic" })).toBe("from-environment");
  expect(saved).toEqual([["anthropic", "entered-key"], ["anthropic", ""]]);
  expect(new KeyRing().persisted).toBe(false);
});

test("a key goes to the server it was entered for and to no other", async () => {
  const saved: unknown[] = [];
  const keys = new KeyRing({
    env: { OPENAI_API_KEY: "from-environment" }, stored: { "openai-compatible": "old-gemini-key" },
    persist: async (...args) => { saved.push(args); return true; },
  });
  const at = (baseUrl?: string) => ({ provider: "openai-compatible" as const, ...(baseUrl ? { baseUrl } : {}) });
  const gemini = at("https://generativelanguage.googleapis.com/v1beta/openai");
  // Without knowing whose it is, the key from an older version is not used at all.
  await keys.adoptOldKey({ provider: "anthropic" });
  expect(keys.get(gemini)).toBeUndefined();
  await keys.adoptOldKey(gemini);
  expect(keys.get(gemini)).toBe("old-gemini-key");
  expect(saved).toEqual([["server:https://generativelanguage.googleapis.com", "old-gemini-key"], ["openai-compatible", ""]]);
  for (const other of [
    "http://localhost:11434/v1", "http://generativelanguage.googleapis.com/v1beta/openai", "https://generativelanguage.googleapis.com:8443/x",
    "https://generativelanguage.googleapis.com.evil.test/v1", "https://generativelanguage.googleapis.com@evil.test/v1", "not an address",
  ]) expect(keys.get(at(other)), other).toBeUndefined();
  expect(keys.get(at())).toBe("from-environment");
  expect(keys.get(at("https://API.openai.com/v1/"))).toBe("from-environment");
  expect(keys.get({ provider: "anthropic" })).toBeUndefined();
  expect(keys.servers()).toEqual(["https://generativelanguage.googleapis.com", "https://api.openai.com"]);
  expect(keys.values()).toEqual(expect.arrayContaining(["old-gemini-key", "from-environment"]));
  await keys.setFor(gemini, "");
  expect(keys.get(gemini)).toBeUndefined();
  await expect(keys.setFor(at("nonsense"), "k")).rejects.toMatchObject({ code: "bad-request" });
  const custom = new KeyRing({ env: { OPENAI_API_KEY: "k-custom", OPENAI_BASE_URL: "https://models.example/v1" } });
  expect([custom.get(at("https://models.example/v1")), custom.get(at())]).toEqual(["k-custom", undefined]);
});

test("keeps several models, each once, and always the one in use", async () => {
  const dir = tempDir({ "settings.json": JSON.stringify({ model: { provider: "anthropic", model: "a" } }) }); // As version 0.2 wrote it.
  const store = await StateStore.open(dir);
  const local = { provider: "openai-compatible" as const, model: "b", baseUrl: "http://localhost:1/v1" };
  await store.setModel(local);
  await store.setModel({ ...local, contextLimit: 5000 });
  await store.setModel({ provider: "anthropic", model: "a" });
  expect(store.savedModels).toEqual([{ provider: "anthropic", model: "a" }, { ...local, contextLimit: 5000 }]);
  await store.forgetModel({ provider: "anthropic", model: "a" });
  expect(store.savedModels).toHaveLength(2);
  await store.forgetModel(local);
  const again = await StateStore.open(dir);
  expect([again.model, again.savedModels]).toEqual([{ provider: "anthropic", model: "a" }, [{ provider: "anthropic", model: "a" }]]);
});

test("a whole drive and the home folder are told apart from a project", () => {
  expect(tooWide("/", "/home/me", "linux")).toBe("drive");
  expect(tooWide("/home/me", "/home/me", "linux")).toBe("home");
  expect(tooWide("/home", "/home/me", "linux")).toBe("home");
  expect(tooWide("/home/me/app", "/home/me", "linux")).toBeNull();
  expect(tooWide("/home/me2", "/home/me", "linux")).toBeNull();
  expect(tooWide("/Volumes/Disk", "/Users/me", "darwin")).toBe("drive");
  expect(tooWide("/Volumes/Disk/app", "/Users/me", "darwin")).toBeNull();
  expect(tooWide("D:\\", "C:\\Users\\me", "win32")).toBe("drive");
  expect(tooWide("\\\\server\\share\\", "C:\\Users\\me", "win32")).toBe("drive");
  expect(tooWide("c:\\users\\ME", "C:\\Users\\me", "win32")).toBe("home");
  expect(tooWide("D:\\app", "C:\\Users\\me", "win32")).toBeNull();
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

test("limits are kept, and a damaged file means that nothing is deleted", async () => {
  const dir = tempDir();
  const store = await StateStore.open(dir);
  expect(store.limits).toEqual({ spendUsd: null, keepDays: null });
  await store.setLimits({ spendUsd: 2, keepDays: 30 });
  expect((await StateStore.open(dir)).limits).toEqual({ spendUsd: 2, keepDays: 30 });
  writeFileSync(path.join(dir, "limits.json"), '{"spendUsd":2,"keepDays":-1}');
  expect((await StateStore.open(dir)).limits.keepDays).toBeNull();
});
