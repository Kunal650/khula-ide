import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach } from "vitest";
import { createAgentService, type AgentServiceOptions } from "../../src/core/agent/index.ts";
import type { AgentDeps, McpTool, Workspace } from "../../src/core/interfaces.ts";
import type {
  Message, ModelProvider, ModelRequest, ModelResponse, ToolCall, ToolResult,
} from "../../src/core/providers/types.ts";
import {
  CoreError,
  type EventName, type Limits, type ModelConfig, type PermissionReply, type PermissionRequest, type ProjectInfo, type SessionState,
} from "../../src/shared/protocol.ts";

const cleanups: (() => Promise<void> | void)[] = [];
export function onCleanup(fn: () => Promise<void> | void): void {
  cleanups.push(fn);
}
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

/** The least that behaves like the real workspace: confined, conflict-checked. */
export function testWorkspace(root: string): Workspace {
  const version = (text: string) => createHash("sha1").update(text).digest("hex");
  const real = async (p: string): Promise<string> =>
    realpath(p).catch(async () => path.join(await real(path.dirname(p)), path.basename(p)));
  const resolve = async (input: string) => {
    const lexical = path.resolve(root, input);
    const absolute = await real(lexical);
    const outside = (p: string) => path.relative(root, p).startsWith("..");
    if (outside(lexical) || outside(absolute)) throw new CoreError("outside-project", `${input} is outside the project`);
    return { relative: path.relative(root, lexical).split(path.sep).join("/"), absolute };
  };
  const files = async (dir = ""): Promise<string[]> => {
    const entries = await readdir(path.join(root, dir), { withFileTypes: true });
    const nested = await Promise.all(entries.filter((e) => e.name !== ".git" && !e.isSymbolicLink()).map((e) =>
      e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));
    return nested.flat().sort();
  };
  const ws: Workspace = {
    root,
    resolve,
    list: async (p) => (await readdir((await resolve(p)).absolute, { withFileTypes: true }))
      .map((e) => ({ name: e.name, path: path.join(p, e.name), type: e.isDirectory() ? "dir" : "file" })),
    read: async (p) => {
      const { relative, absolute } = await resolve(p);
      const content = await readFile(absolute, "utf8").catch(() => {
        throw new CoreError("not-found", `${relative} does not exist`);
      });
      return { path: relative, content, version: version(content) };
    },
    write: async (p, content, base) => {
      const { absolute } = await resolve(p);
      if (base !== undefined && (await ws.read(p)).version !== base) throw new CoreError("conflict", "changed on disk");
      await mkdir(path.dirname(absolute), { recursive: true });
      await writeFile(absolute, content);
      return ws.read(p);
    },
    create: () => Promise.reject(new Error("not used")),
    rename: () => Promise.reject(new Error("not used")),
    delete: async (p) => rm((await resolve(p)).absolute),
    exists: async (p) => existsSync((await resolve(p)).absolute),
    searchText: async ({ query }) => {
      const matches = [];
      for (const file of await files()) {
        const lines = (await readFile(path.join(root, file), "utf8")).split("\n");
        for (const [i, text] of lines.entries()) {
          if (text.includes(query)) matches.push({ path: file, line: i + 1, column: text.indexOf(query) + 1, text });
        }
      }
      return { matches, truncated: false };
    },
    searchFiles: async (query) => (await files()).filter((f) => f.includes(query)),
  };
  return ws;
}

type Step = Partial<ModelResponse> | ((request: ModelRequest) => Partial<ModelResponse> | Promise<Partial<ModelResponse>>);

let callCount = 0;
export function call(name: string, input: unknown): ToolCall {
  return { id: `call_${++callCount}`, name, input };
}
/** An answer that calls tools. */
export function calls(...toolCalls: ToolCall[]): Partial<ModelResponse> {
  return { toolCalls, stopReason: "tool-use" };
}

/** Plays a script. A copy of every request is kept for the test to check. */
export class FakeProvider implements ModelProvider {
  readonly endpoint = "http://fake.test/v1";
  readonly requests: { system: string; messages: Message[]; tools: string[]; specs: ModelRequest["tools"] }[] = [];
  readonly steps: Step[] = [];

  async stream(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push({
      system: request.system, messages: structuredClone(request.messages), tools: request.tools.map((t) => t.name),
      specs: structuredClone(request.tools),
    });
    const step = this.steps.shift() ?? { text: "Done." };
    const result = typeof step === "function" ? await step(request) : step;
    if (result.text) request.onText(result.text);
    return {
      text: "", toolCalls: [], stopReason: "end", costUsd: 0.01,
      usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      ...result,
    };
  }

  get last() {
    return this.requests.at(-1)!;
  }
  /** Tool results in the newest message of the last request. */
  get results(): ToolResult[] {
    const message = this.last.messages.findLast((m) => m.role === "user" && m.parts.some((p) => p.type === "tool-result"));
    return message?.role === "user" ? message.parts.filter((p) => p.type === "tool-result") : [];
  }
}

export interface Harness {
  root: string;
  dataDir: string;
  project: ProjectInfo;
  model: ModelConfig;
  keys: Record<string, string>;
  limits: Limits;
  /** Stands in for the MCP servers. `calls` is what they received. */
  mcp: {
    tools: McpTool[];
    /** Servers that are still connecting when a message is sent. */
    late: string[];
    calls: { server: string; tool: string; input: unknown }[];
    answer: (signal: AbortSignal) => Promise<{ text: string; isError: boolean }>;
  };
  /** Stands in for the language servers. */
  checkFile: AgentDeps["checkFile"];
  readPage: AgentDeps["readPage"];
  /** The outside agents in the settings. */
  outside: Record<string, NonNullable<ReturnType<AgentDeps["outsideAgent"]>>>;
  provider: FakeProvider;
  service: ReturnType<typeof createAgentService>;
  events: { event: EventName; data: any }[];
  id: string;
  write(file: string, content: string): Promise<void>;
  read(file: string): Promise<string>;
  state(): Promise<SessionState>;
  /** Sends and waits until the turn ends. */
  run(text?: string): Promise<SessionState>;
  /** Sends and waits for the first permission request. */
  runUntilAsked(text?: string): Promise<PermissionRequest>;
  asked(): Promise<PermissionRequest>;
  reply(request: PermissionRequest, reply: PermissionReply): Promise<void>;
  idle(): Promise<SessionState>;
  /** A second service on the same folders, as after a restart. */
  restart(): void;
}

export async function until<T>(get: () => T | Promise<T>, ms = 5000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await get();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error("Waited too long");
    await new Promise((r) => setTimeout(r, 5));
  }
}

export async function harness(options: { trusted?: boolean; real?: boolean } & AgentServiceOptions = {}): Promise<Harness> {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "khula-agent-")));
  const root = path.join(base, "project");
  await mkdir(root);
  const provider = new FakeProvider();
  const workspace = testWorkspace(root);
  const h = {
    root,
    dataDir: path.join(base, "data"),
    project: { root, name: "project", trusted: options.trusted ?? true, tooWide: null, instructionsFile: null, rules: { allow: [], deny: [] }, hooks: [], sandbox: { on: false, network: false } },
    model: { provider: "openai-compatible", model: "fake-model", baseUrl: "http://fake.test/v1" },
    keys: {},
    limits: { spendUsd: null, keepDays: null },
    mcp: { tools: [], late: [], calls: [], answer: async () => ({ text: "server says hi", isError: false }) },
    checkFile: () => null,
    readPage: async (url: URL) => ({ url: url.href, status: 200, title: "", text: "", cut: false }),
    outside: {},
    provider,
    events: [],
  } as unknown as Harness;
  const deps: AgentDeps = {
    dataDir: h.dataDir,
    emit: (event, data) => void h.events.push({ event, data }),
    secrets: { get: ({ provider }) => h.keys[provider], values: () => Object.values(h.keys) },
    getModel: () => h.model,
    getLimits: () => h.limits,
    getProject: () => h.project,
    getWorkspace: () => workspace,
    addAllowRule: async (pattern) => void h.project.rules.allow.push(pattern),
    mcp: {
      tools: () => (h.project.trusted ? h.mcp.tools : []),
      settled: async () => h.mcp.late,
      call: (server, tool, input, signal) => {
        h.mcp.calls.push({ server, tool, input });
        return h.mcp.answer(signal);
      },
    },
    checkFile: (file) => (h.project.trusted ? h.checkFile(file) : null),
    personalSkills: [path.join(base, "home", "skills")],
    readPage: (url, options) => h.readPage(url, options),
    outsideAgent: (name) => h.outside[name] ?? null,
    childEnv: () => ({ PATH: process.env.PATH, KHULA_TEST: "yes" }),
  };
  h.restart = () => {
    h.service = createAgentService(deps, {
      ...(options.real ? {} : { providerFactory: options.providerFactory ?? (() => provider) }),
      ...(options.maxModelCalls ? { maxModelCalls: options.maxModelCalls } : {}),
    });
  };
  h.restart();
  h.write = async (file, content) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  };
  h.read = (file) => readFile(path.join(root, file), "utf8");
  h.state = () => h.service["session.open"]({ id: h.id });
  h.idle = () => until(async () => {
    const state = await h.state();
    return state.running ? null : state;
  }, 10_000);
  h.asked = () => until(async () => {
    const state = await h.state();
    if (!state.running) throw new Error(`The turn ended without asking: ${JSON.stringify(state.transcript.at(-1))}`);
    return state.pending[0];
  });
  h.run = async (text = "go") => {
    await h.service["session.send"]({ id: h.id, text });
    return h.idle();
  };
  h.runUntilAsked = async (text = "go") => {
    await h.service["session.send"]({ id: h.id, text });
    return h.asked();
  };
  h.reply = async (request, reply) => {
    await h.service["session.reply"]({ id: h.id, requestId: request.id, reply });
  };
  h.id = (await h.service["session.create"]({})).id;
  onCleanup(async () => {
    await h.service.shutdown();
    await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  return h;
}
