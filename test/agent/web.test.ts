import { expect, test } from "vitest";
import { canSaveAsRule, deniedBy, isAllowed, isWebAllowed, webDeniedBy } from "../../src/core/agent/rules.ts";
import { call, calls, type Harness, harness } from "./helpers.ts";

const read = (url: string, start?: number) => call("read_web_page", { url, reason: "To learn", ...(start !== undefined && { start }) });
const only = (allow: string[], deny: string[] = []) => ({ allow, deny });

test("rules for sites", () => {
  const can = (rule: string, url: string): boolean => isWebAllowed(new URL(url), only([rule]));
  expect(can("web:docs.example.com", "https://docs.example.com/a")).toBe(true);
  expect(can("web:*.example.com", "https://docs.example.com/a")).toBe(true);
  expect(can("web: B\u00fccher.example", "https://xn--bcher-kva.example/")).toBe(true);
  for (const [rule, url] of [
    ["web:docs.example.com", "http://docs.example.com/"], ["web:docs.example.com", "https://docs.example.com:8443/"], ["web:docs.example.com", "https://docs.example.com.evil.net/"],
    ["web:docs.example.com", "https://xdocs.example.com/"], ["web:*.example.com", "https://example.com/"], ["web:*.example.com", "https://evilexample.com/"],
    ["web:*", "https://example.com/"], ["web:", "https://example.com/"], ["web:exam*", "https://example.com/"], ["*", "https://example.com/"], ["docs.example.com", "https://docs.example.com/"],
    ["mcp:docs.example.com", "https://docs.example.com/"],
  ] as const) expect([rule, url, can(rule, url)]).toEqual([rule, url, false]);

  const no = (rule: string, url: string): boolean => webDeniedBy(new URL(url), only([], [rule])) === rule;
  for (const [rule, url] of [
    ["web:example.com", "https://example.com/x"], ["web:example.com", "http://example.com:81/"], ["WEB: Example.com ", "https://example.com/"], ["web:https://example.com/", "https://example.com/x"],
    ["web:*.example.com", "https://example.com/"], ["web:*.example.com", "https://a.b.example.com:444/"], ["web:*", "https://example.com/"], ["web:", "https://example.com/"], ["web:exam*", "https://example.com/"],
  ] as const) expect([rule, url, no(rule, url)]).toEqual([rule, url, true]);
  expect(no("web:example.com", "https://notexample.com/")).toBe(false);

  // Neither kind of rule reaches into the other.
  expect(isAllowed("web:x y", only(["web:*"]))).toBe(false);
  expect(deniedBy("web:x", only([], ["web:*"]))).toBeUndefined();
  expect(canSaveAsRule("web:example.com")).toBe(false);
});

const outputs = (h: Harness): string[] => h.provider.results.map((result) => result.output);

test("asks with the whole address, and only then reads", async () => {
  const h = await harness();
  const asked: string[] = [];
  h.readPage = async (url) => { asked.push(url.href); return { url: url.href, status: 200, title: "Guide", text: "a".repeat(30_000) + "b".repeat(100), cut: false }; };
  h.provider.steps.push(calls(read("https://docs.example.com/a?q=1#here")));
  const request = await h.runUntilAsked();
  expect(request).toMatchObject({ kind: "web", url: "https://docs.example.com/a?q=1", host: "docs.example.com", reason: "To learn" });
  expect(asked).toEqual([]);
  // The rest of the page needs neither a question nor a second visit.
  h.provider.steps.push(calls(read("https://docs.example.com/a?q=1", 30_000)));
  await h.reply(request, { decision: "allow" });
  await h.idle();
  expect(asked).toEqual(["https://docs.example.com/a?q=1"]);
  expect(outputs(h)[0]).toBe(`https://docs.example.com/a?q=1\nTitle: Guide\n\n${"b".repeat(100)}`);
  expect(h.project.rules.allow).toEqual([]);
  const activity = await h.service["session.activity"]({ id: h.id });
  expect(activity.some((entry) => entry.kind === "permission" && entry.summary === "Allowed by person: read https://docs.example.com/a?q=1")).toBe(true);
  expect(JSON.stringify(activity.filter((entry) => entry.kind === "model-request"))).toContain("(web page https://docs.example.com/a?q=1");
});

test("always allow covers the site and no other", async () => {
  const h = await harness();
  h.provider.steps.push(calls(read("https://docs.example.com/a")), calls(read("https://docs.example.com/b"), read("https://example.com/")));
  await h.reply(await h.runUntilAsked(), { decision: "allow-always" });
  const request = await h.asked();
  expect(request).toMatchObject({ kind: "web", host: "example.com" });
  expect(h.project.rules.allow).toEqual(["web:docs.example.com"]);
  await h.reply(request, { decision: "deny", feedback: "Not that one" });
  await h.idle();
  expect(outputs(h)[1]).toContain("Not that one");

  // Without encryption there is no such rule.
  h.provider.steps.push(calls(read("http://plain.example.com/")));
  await h.reply(await h.runUntilAsked(), { decision: "allow-always" });
  await h.idle();
  expect(h.project.rules.allow).toEqual(["web:docs.example.com"]);
});

test.each([
  ["a deny rule", { rules: only(["web:x.example"], ["web:*.example"]) }, /rules deny/],
  ["restricted mode", { trusted: false }, /not marked this project as trusted/],
])("%s refuses without asking", async (_, change, text) => {
  const h = await harness();
  Object.assign(h.project, change);
  h.readPage = async () => { throw new Error("must not be read"); };
  h.provider.steps.push(calls(read("https://x.example/"), read("http://127.0.0.1/"), read("https://x.example/", 5)));
  await h.run();
  expect(outputs(h)[0]).toMatch(text);
  expect(outputs(h)[1]).toMatch(/own network/);
  expect(outputs(h)[2]).toMatch(text);
});

test("reading is of use for a plan, and a rule that comes meanwhile counts", async () => {
  const h = await harness();
  let reads = 0;
  h.readPage = async (url, { mayFollow }) => {
    reads++;
    expect(mayFollow(new URL("https://bad.example/"))).toBe(false);
    return { url: url.href, status: 301, title: "", text: "", cut: false, movedTo: "https://bad.example/" };
  };
  await h.service["session.setMode"]({ id: h.id, mode: "plan" });
  h.provider.steps.push(calls(read("https://a.example/")), calls(read("https://b.example/")));
  const first = await h.runUntilAsked();
  h.project.rules.deny.push("web:bad.example");
  await h.reply(first, { decision: "allow" });
  const second = await h.asked();
  expect(outputs(h)[0]).toContain("was not opened: https://bad.example/");
  h.project.rules.deny.push("web:b.example");
  await h.reply(second, { decision: "allow" });
  await h.idle();
  expect(outputs(h)[0]).toMatch(/rules deny/);
  expect(reads).toBe(1);
});
