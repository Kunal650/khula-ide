import { existsSync } from "node:fs";
import { mkdir, readdir, symlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import type { SessionState } from "../../src/shared/protocol.ts";
import { limitsSchema } from "../../src/core/schemas.ts";
import { call, calls, type Harness, harness } from "./helpers.ts";

const look = () => calls(call("list_dir", {}));
const last = (state: SessionState) => state.transcript.at(-1);
const told = (h: Harness) => h.provider.last.messages.flatMap((m) => (m.role === "user" ? m.parts : [])).map((p) => (p.type === "text" ? p.text : "")).join("\n");

describe("the spending limit", () => {
  test("the agent asks before the request after the limit, and again after as much", async () => {
    const h = await harness(); // Each request costs $0.01.
    h.limits.spendUsd = 0.02;
    h.provider.steps.push(look(), look(), look(), look());
    const first = await h.runUntilAsked();
    expect(first).toMatchObject({ kind: "spending", spentUsd: 0.02, limitUsd: 0.02 });
    expect(h.provider.requests).toHaveLength(2);
    await h.reply(first, { decision: "allow" });
    const second = await h.asked();
    expect(second.id).not.toBe(first.id);
    expect(h.provider.requests).toHaveLength(4);
    await h.reply(second, { decision: "deny", feedback: "Use fewer steps" });
    const state = await h.idle();
    expect(h.provider.requests).toHaveLength(4);
    expect(last(state)).toMatchObject({ type: "notice", level: "info", text: expect.stringContaining("Stopped at your spending limit") });
    // A new message does not get around it, not even after a restart.
    h.restart();
    const third = await h.runUntilAsked("go on");
    expect(third.kind).toBe("spending");
    expect(h.provider.requests).toHaveLength(4);
    await h.reply(third, { decision: "allow" });
    await h.idle();
    expect(told(h)).toContain("Use fewer steps");
  });

  test("no mode answers for the person, and stopping spends nothing", async () => {
    const h = await harness();
    h.limits.spendUsd = 0.01;
    await h.service["session.setMode"]({ id: h.id, mode: "auto-edit" });
    h.provider.steps.push(look(), look());
    const request = await h.runUntilAsked();
    await h.service["session.setMode"]({ id: h.id, mode: "plan" });
    expect((await h.asked()).id).toBe(request.id);
    await h.service["session.stop"]({ id: h.id });
    await h.idle();
    expect(h.provider.requests).toHaveLength(1);
  });

  test("a model without a known price is said to be outside the limit, once", async () => {
    const h = await harness();
    h.limits.spendUsd = 0.01;
    h.provider.steps.push({ ...look(), costUsd: null }, look(), { text: "Done." });
    const state = await h.run();
    expect(h.provider.requests).toHaveLength(3);
    expect(state.transcript.filter((item) => item.type === "notice" && item.text.includes("does not know the price"))).toHaveLength(1);
  });

  test("a limit is a positive amount, or none", () => {
    for (const spendUsd of [0, -1, NaN, Infinity, "1"]) expect(limitsSchema.safeParse({ spendUsd, keepDays: null }).success, String(spendUsd)).toBe(false);
    for (const keepDays of [0, -5, 1.5]) expect(limitsSchema.safeParse({ spendUsd: null, keepDays }).success, String(keepDays)).toBe(false);
    expect(limitsSchema.safeParse({ spendUsd: null, keepDays: null }).success).toBe(true);
  });
});

test("old sessions are counted and deleted, and nothing else is", async () => {
  const h = await harness();
  const sessions = path.join(h.dataDir, "sessions");
  const [project] = await readdir(sessions);
  const long = new Date(Date.now() - 40 * 86_400_000);
  const make = async (dir: string, at: Date) => {
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "session.json"), "{}");
    await utimes(path.join(dir, "session.json"), at, at);
    return dir;
  };
  const old = await make(path.join(sessions, project!, "20260101000000-aaaaaaaaaaaa"), long);
  const elsewhere = await make(path.join(sessions, "0123456789abcdef", "20260101000000-bbbbbbbbbbbb"), long);
  const recent = await make(path.join(sessions, project!, "20260101000000-cccccccccccc"), new Date(Date.now() - 20 * 86_400_000));
  const foreign = await make(path.join(sessions, project!, "my notes"), long);
  const outside = await make(path.join(h.root, "20260101000000-dddddddddddd"), long);
  await symlink(outside, path.join(sessions, project!, "20260101000000-eeeeeeeeeeee"), "junction");
  const own = path.join(sessions, project!, h.id); // Open, though its file is old.
  await utimes(path.join(own, "session.json"), long, long);
  expect(await h.service.oldSessions(30, false)).toBe(2);
  expect(existsSync(old)).toBe(true);
  expect(await h.service.oldSessions(30, true)).toBe(2);
  expect([old, elsewhere, recent, foreign, outside, own].map((dir) => existsSync(path.join(dir, "session.json")))).toEqual([false, false, true, true, true, true]);
});

test("an attached text file goes to the model once, and the log names it", async () => {
  const h = await harness();
  const file = { name: "a\"\nb.txt", text: "Secret plan: tea" };
  await h.service["session.send"]({ id: h.id, text: "", files: [file] });
  const state = await h.idle();
  expect(state.transcript[0]).toMatchObject({ type: "user", files: [file] });
  expect(state.title).toBe("a\"");
  expect(told(h)).toContain("attached the file \"a\\\"\\nb.txt\"");
  expect(told(h)).toContain("Secret plan: tea");
  const log = JSON.stringify(await h.service["session.activity"]({ id: h.id }));
  expect(log).toContain("attached file");
  expect(log).not.toContain("Secret plan");
  expect(await h.service["session.list"]({ query: "b.txt" })).toHaveLength(1);
  await expect(h.service["session.send"]({ id: h.id, text: "x", files: [{ name: "a", text: "x".repeat(400_001) }] })).rejects.toThrow("too long");
  await expect(h.service["session.send"]({ id: h.id, text: "x", files: Array(7).fill(file) })).rejects.toThrow("6 files at most");
});

test("a file attached while the agent works is read before its next step", async () => {
  const h = await harness();
  h.provider.steps.push(async () => {
    await h.service["session.send"]({ id: h.id, text: "", files: [{ name: "late.txt", text: "late words" }] });
    return look();
  });
  await h.run();
  expect(told(h)).toContain("late words");
});
