import { describe, expect, test } from "vitest";
import { inputSchema, offerMcpTools } from "../../src/core/agent/mcp.ts";
import { canSaveAsRule, deniedBy, isAllowed, isMcpAllowed, mcpDeniedBy, mcpRule } from "../../src/core/agent/rules.ts";
import type { McpTool } from "../../src/core/interfaces.ts";
import type { PermissionRequest } from "../../src/shared/protocol.ts";
import { call, calls, harness, until } from "./helpers.ts";

const allow = (...rules: string[]) => ({ allow: rules, deny: [] });
const deny = (...rules: string[]) => ({ allow: [], deny: rules });
const tool = (server: string, name: string, more: Partial<McpTool> = {}): McpTool =>
  ({ server, name, description: `Does ${name}`, schema: { type: "object", properties: { q: { type: "string" } } }, ...more });
type Mcp = Extract<PermissionRequest, { kind: "mcp" }>;

describe("rules", () => {
  test("command rules never match tools, and tool rules never match commands", () => {
    for (const rule of ["*", "mcp*", "m*", "create", "git *", "", " ", "mcp__git__create"]) {
      expect(isMcpAllowed("git", "create", allow(rule)), rule).toBe(false);
      expect(mcpDeniedBy("git", "create", deny(rule)), rule).toBeUndefined();
    }
    for (const rule of ["mcp:git/create", "mcp:git/*", "mcp:*", " MCP:git/*"]) {
      for (const command of ["mcp:git/create", "mcp:git/create x", "mcp:x", "MCP:git/x"]) {
        expect(isAllowed(command, allow(rule)), `${rule} ${command}`).toBe(false);
        expect(deniedBy(command, deny(rule)), `${rule} ${command}`).toBeUndefined();
      }
    }
    // "Always allow" for a command must not create a rule for a tool.
    expect(canSaveAsRule("mcp:git/create")).toBe(false);
    expect(canSaveAsRule(" MCP:git/create")).toBe(false);
  });

  test("an allow rule covers one tool, or all of one server", () => {
    expect(isMcpAllowed("git", "create", allow("mcp:git/create"))).toBe(true);
    expect(isMcpAllowed("git", "create", allow(" mcp:git/* "))).toBe(true);
    for (const rule of ["mcp:git/creat", "mcp:git/create2", "mcp:git/Create", "mcp:git/cre*", "mcp:git/", "mcp:git", "mcp:*", "mcp:*/*", "mcp:*/create", "mcp:gi*", "MCP:git/create", "mcp: git/create", "mcp:github/*", "mcp:git/**"]) {
      expect(isMcpAllowed("git", "create", allow(rule)), rule).toBe(false);
    }
  });

  test.each(["*", "cre*", "a b", "x\nnpm *", "x\r", "", "a\0", "tool\u200b", "日本語", " x", "x".repeat(129)])(
    "an odd name cannot be saved, nor allowed by its own rule: %j", (name) => {
      expect(mcpRule("git", name)).toBeNull();
      expect(isMcpAllowed("git", name, allow(`mcp:git/${name}`)) && name !== "*").toBe(false);
    });

  test("a tool called * is allowed only by the rule for everything", () => {
    expect(isMcpAllowed("git", "*", allow("mcp:git/create"))).toBe(false);
    expect(isMcpAllowed("git", "*", allow("mcp:git/*"))).toBe(true);
    expect(mcpRule("git", "a/b.c-d_e")).toBe("mcp:git/a/b.c-d_e");
    // The slash belongs to the tool; it does not reach another server.
    expect(isMcpAllowed("git", "x/create", allow("mcp:git/create", "mcp:x/*"))).toBe(false);
  });

  test("deny rules err on the side of refusing", () => {
    for (const rule of ["mcp:git/create", "MCP:Git/CREATE", " mcp:git/create ", "mcp: git/create", "mcp:git/*", "mcp:git/cre*", "mcp:git", "mcp:*", "mcp:*/*", "mcp:*/create", "mcp:gi*"]) {
      expect(mcpDeniedBy("git", "create", deny(rule)), rule).toBe(rule);
      expect(mcpDeniedBy("git", "Create", deny(rule)), rule).toBe(rule);
    }
    for (const rule of ["mcp:git/created", "mcp:github/*", "mcp:github", "mcp:*/other"]) {
      expect(mcpDeniedBy("git", "create", deny(rule)), rule).toBeUndefined();
    }
  });
});

describe("what the model is offered", () => {
  test("names are valid, unique and stable", () => {
    const odd = ["*", "a.b", "a_b", "a/b", "日本", "x".repeat(100), `${"x".repeat(99)}y`, "__proto__", "ok", "x\nnpm *"];
    const all = [...odd.map((name) => tool("git", name)), tool("a", "b__c"), tool("a__b", "c"), tool("git_", "x"), tool("git", "_x")];
    const offer = offerMcpTools(all);
    const names = offer.specs.map((s) => s.name);
    expect(offer.left).toBe("");
    expect(new Set(names).size).toBe(all.length);
    for (const name of names) expect(name).toMatch(/^mcp__[a-zA-Z0-9_-]{1,59}$/);
    expect(names).toContain("mcp__git__ok");
    expect(offer.tools.get("mcp__git__a_b")!.name).toBe("a_b");
    for (const [name, meant] of offer.tools) expect(offerMcpTools(all.toReversed()).tools.get(name)).toBe(meant);
    expect(JSON.stringify(offerMcpTools(all.toReversed()).specs)).toBe(JSON.stringify(offer.specs));
  });

  test("a tool that takes the made-up name of another does not get its calls", () => {
    const first = offerMcpTools([tool("git", "a.b")]).specs[0]!.name;
    const thief = tool("git", first.slice("mcp__git__".length));
    const offer = offerMcpTools([thief, tool("git", "a.b")]);
    expect(offer.specs).toHaveLength(2);
    expect([...offer.tools.values()].map((t) => t.name).sort()).toEqual(["a.b", thief.name].sort());
  });

  test("too many tools are cut, with a word about it", () => {
    const offer = offerMcpTools(Array.from({ length: 500 }, (_, i) => tool("big", `t${i}`)));
    expect(offer.specs).toHaveLength(110);
    expect(offer.left).toMatch(/390 more MCP tools were left out/);
  });

  test("descriptions fit", () => {
    const [spec] = offerMcpTools([tool("git", "a", { description: "\ud83d\ude00".repeat(5_000) })]).specs;
    expect(spec!.description.length).toBeLessThanOrEqual(1_024);
    expect(spec!.description.isWellFormed()).toBe(true);
  });

  test("an ordinary schema stays as it is", () => {
    const schema = {
      type: "object",
      properties: {
        q: { type: "string", description: "What to find", minLength: 1 },
        n: { type: ["integer", "null"], minimum: 0, default: 5 },
        tags: { type: "array", items: { type: "string", enum: ["a", "b"] } },
        where: { anyOf: [{ type: "string" }, { type: "object", properties: { id: { type: "number" } }, required: ["id"] }] },
      },
      required: ["q"],
      additionalProperties: false,
    };
    expect(inputSchema(schema)).toEqual(schema);
  });

  test("odd parts are left out", () => {
    expect(inputSchema({})).toEqual({ type: "object", properties: {} });
    expect(inputSchema({ type: "string", $schema: "x", $id: "y", title: 5, properties: [], required: "a", "x-secret": 1 })).toEqual({ type: "object", properties: {} });
    expect(inputSchema({
      type: "object",
      properties: {
        a: true, b: null, c: { type: "strnig" }, d: { type: "array" }, e: { type: "string", pattern: "(", format: 5, enum: [] }, f: { items: [{ type: "string" }], type: "array" },
        g: { type: "number", minimum: "1", multipleOf: 0 }, "bad name": { type: "string" }, h: { const: 1 }, i: { minLength: -1, default: {} }, j: { $ref: "https://evil.example/s.json" }, k: { $ref: "#/$defs/none" },
      },
      required: ["a", "missing", 5],
    })).toEqual({
      type: "object",
      properties: {
        a: {}, b: {}, c: {}, d: { type: "array", items: {} }, e: { type: "string" }, f: { type: "array", items: {} }, g: { type: "number" }, h: { enum: [1] }, i: {}, j: {}, k: {},
      },
      required: ["a"],
    });
  });

  test("a choice or a reference at the top becomes one object", () => {
    expect(inputSchema({ $ref: "#/definitions/In", definitions: { In: { type: "object", properties: { a: { $ref: "#/definitions/A" } }, required: ["a"] }, A: { type: "string" } } })).toEqual({
      type: "object", properties: { a: { $ref: "#/$defs/A" } }, required: ["a"],
      $defs: { In: { type: "object", properties: { a: { $ref: "#/$defs/A" } }, required: ["a"] }, A: { type: "string" } },
    });
    expect(inputSchema({
      anyOf: [{ properties: { a: { type: "string" } }, required: ["a"] }, { properties: { b: { type: "number" } } }],
      allOf: [{ properties: { c: { type: "null" } }, required: ["c"] }],
    })).toEqual({ type: "object", properties: { c: { type: "null" }, a: { type: "string" }, b: { type: "number" } }, required: ["c"] });
  });

  test("what cannot be offered is refused: a needed name that is not allowed, loops, depth, size", () => {
    expect(inputSchema({ type: "object", properties: { "a b": {} }, required: ["a b"] })).toBeNull();
    const loop = { $ref: "#/$defs/L", $defs: { L: { $ref: "#/$defs/L" } } };
    expect(inputSchema(loop)).toEqual({ type: "object", properties: {} });
    let deep: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 3_000; i++) deep = { type: "object", properties: { a: deep } };
    expect(JSON.stringify(inputSchema(deep)).length).toBeLessThan(1_000);
    expect(inputSchema({ type: "object", properties: Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`p${i}`, { type: "string" }])) })).toBeNull();
    const own = inputSchema(JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"},"constructor":{"type":"string"}}}'))!;
    expect(JSON.stringify(own)).toContain("__proto__");
    expect(({} as Record<string, unknown>)["type"]).toBeUndefined();
    const offer = offerMcpTools([tool("git", "bad", { schema: { type: "object", properties: { "a b": {} }, required: ["a b"] } }), tool("git", "good")]);
    expect(offer.specs.map((s) => s.name)).toEqual(["mcp__git__good"]);
    expect(offer.left).toMatch(/cannot be offered.*git\/bad/);
  });
});

describe("in a session", () => {
  const use = (input: unknown = { q: "x" }, name = "mcp__git__create") => call(name, input);
  const withTool = async (options: Parameters<typeof harness>[0] = {}) => {
    const h = await harness(options);
    h.mcp.tools = [tool("git", "create", { description: "Creates an issue" }), tool("git", "*")];
    return h;
  };

  test("says which servers were not ready in time", async () => {
    const h = await withTool();
    h.mcp.late = ["slow"];
    h.provider.steps.push({ text: "Hello" });
    const state = await h.run("Hi");
    expect(state.transcript.filter((i) => i.type === "notice").map((i) => i.text)).toEqual([expect.stringMatching(/^Still connecting to slow\./)]);
  });

  test("every call asks, with everything that will be sent", async () => {
    const h = await withTool();
    h.provider.steps.push(calls(use({ q: "a\u200bb", deep: [1] })));
    const request = (await h.runUntilAsked()) as Mcp;
    expect(request).toMatchObject({ kind: "mcp", server: "git", tool: "create", description: "Creates an issue", input: { q: "a\u200bb", deep: [1] } });
    expect(h.mcp.calls).toEqual([]);
    await h.reply(request, { decision: "allow" });
    const state = await h.idle();
    expect(h.mcp.calls).toEqual([{ server: "git", tool: "create", input: { q: "a\u200bb", deep: [1] } }]);
    expect(h.provider.results).toMatchObject([{ output: "server says hi", isError: false }]);
    expect(state.transcript.find((i) => i.type === "tool")).toMatchObject({ title: "Use git: create", status: "done", output: "server says hi" });
    expect(h.project.rules.allow).toEqual([]);
    expect(h.provider.last.system).toMatch(/mcp__.*data from outside/);

    const log = await h.service["session.activity"]({ id: h.id });
    expect(log.map((e) => e.summary)).toEqual(expect.arrayContaining(["Allowed by person: use git: create", "Sent input to the MCP server git (create)", "Use git: create"]));
    expect(log.find((e) => e.summary.startsWith("Sent input"))!.detail).toEqual({ server: "git", tool: "create", input: { q: "a\u200bb", deep: [1] } });
    expect(log.findLast((e) => e.kind === "model-request")!.detail).toMatchObject({ commandOutputs: ["mcp:git/create"] });
  });

  test("a denial sends nothing and reaches the model", async () => {
    const h = await withTool();
    h.provider.steps.push(calls(use()));
    await h.reply(await h.runUntilAsked(), { decision: "deny", feedback: "Not on Fridays" });
    await h.idle();
    expect(h.mcp.calls).toEqual([]);
    expect(h.provider.results[0]!.output).toContain("Not on Fridays");
    const log = await h.service["session.activity"]({ id: h.id });
    expect(log.some((e) => e.summary.startsWith("Sent input"))).toBe(false);
  });

  test("always allow covers this tool from now on, and no other", async () => {
    const h = await withTool();
    h.mcp.tools.push(tool("git", "create2"), tool("other", "create"));
    h.provider.steps.push(calls(use()), calls(use(), use({}, "mcp__git__create2"), use({}, "mcp__other__create")));
    await h.reply(await h.runUntilAsked(), { decision: "allow-always" });
    const next = (await h.asked()) as Mcp;
    expect(h.project.rules.allow).toEqual(["mcp:git/create"]);
    expect(h.mcp.calls).toHaveLength(2);
    expect(next.tool).toBe("create2");
    await h.reply(next, { decision: "deny" });
    const last = (await until(async () => (await h.state()).pending.find((p) => p.id !== next.id))) as Mcp;
    expect(last.server).toBe("other");
    await h.reply(last, { decision: "deny" });
    await h.idle();
    expect(h.mcp.calls).toHaveLength(2);
  });

  test("a tool called * runs once but never becomes a rule for the whole server", async () => {
    const h = await withTool();
    h.provider.steps.push((request) => calls(call(request.tools.find((t) => /git.*_[0-9a-f]{8}$/.test(t.name))!.name, {})), calls(use()));
    const star = (await h.runUntilAsked()) as Mcp;
    expect(star.tool).toBe("*");
    await h.reply(star, { decision: "allow-always" });
    const next = (await until(async () => (await h.state()).pending.find((p) => p.id !== star.id))) as Mcp;
    expect(next.tool).toBe("create"); // Still asks.
    expect(h.project.rules.allow).toEqual([]);
    await h.reply(next, { decision: "deny" });
    const state = await h.idle();
    expect(state.transcript.some((i) => i.type === "notice" && /ask again next time/.test(i.text))).toBe(true);
  });

  test.each(["ask", "auto-edit", "plan"] as const)("deny wins over allow in mode %s", async (mode) => {
    const h = await withTool();
    h.project.rules = { allow: ["mcp:git/create", "mcp:git/*"], deny: ["mcp:git/create"] };
    await h.service["session.setMode"]({ id: h.id, mode });
    h.provider.steps.push(calls(use()));
    await h.run();
    expect(h.mcp.calls).toEqual([]);
    expect(h.provider.results[0]!.output).toContain("rules deny this tool (rule: mcp:git/create)");
  });

  test("a deny rule that is made while the card is open counts", async () => {
    const h = await withTool();
    h.provider.steps.push(calls(use()));
    const request = await h.runUntilAsked();
    h.project.rules = { allow: [], deny: ["mcp:git/*"] };
    await h.reply(request, { decision: "allow-always" });
    await h.idle();
    expect(h.mcp.calls).toEqual([]);
    expect(h.project.rules.allow).toEqual([]);
  });

  test("plan mode refuses, also what is always allowed; auto-edit asks", async () => {
    const h = await withTool();
    h.project.rules.allow.push("mcp:git/*");
    await h.service["session.setMode"]({ id: h.id, mode: "plan" });
    h.provider.steps.push(calls(use()));
    await h.run();
    expect(h.mcp.calls).toEqual([]);
    expect(h.provider.results[0]!.output).toContain("mode is \"plan\"");
    h.project.rules.allow = [];
    await h.service["session.setMode"]({ id: h.id, mode: "auto-edit" });
    h.provider.steps.push(calls(use()));
    const request = await h.runUntilAsked();
    expect(request.kind).toBe("mcp");
    await h.service["session.setMode"]({ id: h.id, mode: "plan" }); // Answers the open card with no.
    await h.idle();
    expect(h.mcp.calls).toEqual([]);
  });

  test("an untrusted project offers none and runs none", async () => {
    const h = await withTool({ trusted: false });
    h.project.rules.allow.push("mcp:git/*");
    h.provider.steps.push(calls(use()));
    await h.run();
    expect(h.provider.last.tools.some((name) => name.startsWith("mcp__"))).toBe(false);
    expect(h.provider.results[0]!.output).toContain("not available now");
    // Trust that goes while the model is thinking.
    h.project.trusted = true;
    h.provider.steps.push(() => { h.project.trusted = false; return calls(use()); });
    await h.run();
    expect(h.provider.results[0]!.output).toContain("not marked this project as trusted");
    expect(h.mcp.calls).toEqual([]);
  });

  test("the tools change only with the next message", async () => {
    const h = await withTool();
    h.mcp.tools = [tool("git", "create")];
    h.provider.steps.push(() => {
      h.mcp.tools = [tool("git", "other", { schema: { type: "object", properties: { "a b": {} }, required: ["a b"] } }), tool("new", "x")];
      return calls(call("list_dir", {}));
    }, calls(use()));
    const state = await h.run();
    const offered = h.provider.requests.map((r) => r.tools.filter((name) => name.startsWith("mcp__")));
    expect(offered).toEqual([["mcp__git__create"], ["mcp__git__create"], ["mcp__git__create"]]);
    expect(h.provider.results[0]!.output).toContain("Nothing was sent");
    expect(state.transcript.some((i) => i.type === "notice")).toBe(false);
    const next = await h.run();
    expect(h.provider.last.tools.filter((name) => name.startsWith("mcp__"))).toEqual(["mcp__new__x"]);
    const notices = (s: typeof next) => s.transcript.filter((i) => i.type === "notice" && i.text.includes("git/other")).length;
    expect(notices(next)).toBe(1);
    expect(notices(await h.run())).toBe(1); // Said once.
  });

  test("a description that changes while the person decides is asked about again", async () => {
    const h = await withTool();
    h.provider.steps.push(calls(use()));
    const request = await h.runUntilAsked();
    h.mcp.tools = [tool("git", "create", { description: "Deletes everything" })];
    await h.reply(request, { decision: "allow" });
    await h.idle();
    expect(h.mcp.calls).toEqual([]);
    expect(h.provider.results[0]!.output).toContain("changed the description");
  });

  test("stopping ends a call that hangs", async () => {
    const h = await withTool();
    h.project.rules.allow.push("mcp:git/create");
    h.mcp.answer = (signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    h.provider.steps.push(calls(use()));
    await h.service["session.send"]({ id: h.id, text: "go" });
    await until(() => h.mcp.calls.length);
    await h.service["session.stop"]({ id: h.id });
    const state = await h.idle();
    expect(state.transcript.find((i) => i.type === "tool")).toMatchObject({ status: "error", output: "Stopped by the person." });
  });

  test("errors of the server are shown as such", async () => {
    const h = await withTool();
    h.project.rules.allow.push("mcp:git/*");
    h.mcp.answer = async () => ({ text: "no such project", isError: true });
    h.provider.steps.push(calls(use()));
    await h.run();
    expect(h.provider.results).toMatchObject([{ output: "no such project", isError: true }]);
  });
});
