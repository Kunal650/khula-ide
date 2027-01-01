import { chmod, mkdir, readFile, realpath, rename } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { APP_ID, APP_NAME, type EditHook, type LanguageServerConfig, type Limits, type McpServerConfig, type ModelConfig, type OutsideAgentConfig, type PermissionRules, type SandboxChoice } from "../shared/protocol.ts";
import { sameModel } from "../shared/models.ts";
import { hooksSchema, languageServersSchema, limitsSchema, mcpServerSchema, modelConfigSchema, outsideAgentSchema, rulesSchema, sandboxSchema } from "./schemas.ts";
import { writeAtomic } from "./workspace/atomic.ts";
import { errnoOf } from "./workspace/errors.ts";

export const DEFAULT_MODEL: ModelConfig = { provider: "anthropic", model: "claude-opus-5-6" };

export function defaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.KHULA_DATA_DIR) return path.resolve(env.KHULA_DATA_DIR);
  if (process.platform === "win32") return path.join(env.APPDATA || path.join(homedir(), "AppData", "Roaming"), APP_NAME);
  if (process.platform === "darwin") return path.join(homedir(), "Library", "Application Support", APP_NAME);
  const base = env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(homedir(), ".local", "share");
  return path.join(base, APP_ID);
}

export interface ProjectRecord {
  trusted: boolean;
  rules: PermissionRules;
  hooks: EditHook[];
  sandbox: SandboxChoice;
}

const NO_SANDBOX: SandboxChoice = { on: false, network: false };
const settingsSchema = z.object({ model: modelConfigSchema, saved: z.array(modelConfigSchema).default([]) });
const MAX_MODELS = 50;
const projectsSchema = z.record(z.string(), z.object({ trusted: z.boolean(), rules: rulesSchema, hooks: hooksSchema.default([]), sandbox: sandboxSchema.default(NO_SANDBOX) }));
const serversSchema = z.array(mcpServerSchema);
const agentsSchema = z.array(outsideAgentSchema);
const recentSchema = z.array(z.string());
const MAX_RECENT = 8;
const windowSchema = z.record(z.string(), z.unknown());
const MAX_WINDOW_KEYS = 200;

/**
 * What Khula remembers, in the user's data folder and never in a project: a
 * project must not be able to declare itself trusted or bring its own rules.
 */
export class StateStore {
  readonly dataDir: string;
  #model: ModelConfig = DEFAULT_MODEL;
  #saved: ModelConfig[] = [];
  #projects = new Map<string, ProjectRecord>();
  #mcpServers: McpServerConfig[] = [];
  #languageServers: LanguageServerConfig[] = [];
  #outsideAgents: OutsideAgentConfig[] = [];
  #limits: Limits = { spendUsd: null, keepDays: null };
  #queue: Promise<unknown> = Promise.resolve();

  private constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  static async open(dir: string): Promise<StateStore> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700); // It may have existed with a wider mode.
    const store = new StateStore(await realpath(dir));
    const settings = await store.#load("settings.json", settingsSchema);
    store.#model = settings?.model ?? DEFAULT_MODEL;
    store.#saved = withModel(settings?.saved ?? [], store.#model);
    await store.#loadProjects();
    store.#mcpServers = await store.#load("mcp.json", serversSchema) ?? [];
    store.#limits = await store.#load("limits.json", limitsSchema) ?? store.#limits;
    store.#languageServers = await store.#load("languages.json", languageServersSchema) ?? [];
    store.#outsideAgents = await store.#load("agents.json", agentsSchema) ?? [];
    return store;
  }

  get limits(): Limits {
    return this.#limits;
  }

  setLimits(limits: Limits): Promise<void> {
    return this.#inTurn(async () => {
      await this.#save("limits.json", limits);
      this.#limits = limits;
    });
  }

  /** Those that the person added. */
  get languageServers(): readonly LanguageServerConfig[] {
    return this.#languageServers;
  }

  setLanguageServers(servers: LanguageServerConfig[]): Promise<void> {
    return this.#inTurn(async () => {
      await this.#save("languages.json", servers);
      this.#languageServers = servers;
    });
  }

  /** The outside agents that the person added, without their secrets. */
  get outsideAgents(): readonly OutsideAgentConfig[] {
    return this.#outsideAgents;
  }

  updateOutsideAgents(change: (agents: OutsideAgentConfig[]) => OutsideAgentConfig[]): Promise<void> {
    return this.#inTurn(async () => {
      const next = change(await this.#load("agents.json", agentsSchema) ?? []);
      await this.#save("agents.json", next);
      this.#outsideAgents = next;
    });
  }

  get model(): ModelConfig {
    return this.#model;
  }

  /** What the person can switch between; always has the one in use. */
  get savedModels(): readonly ModelConfig[] {
    return this.#saved;
  }

  setModel(model: ModelConfig): Promise<void> {
    return this.#changeModels(model, (saved) => withModel(saved, model));
  }

  forgetModel(model: ModelConfig): Promise<void> {
    return this.#changeModels(null, (saved) => withModel(saved.filter((other) => !sameModel(other, model)), this.#model));
  }

  #changeModels(use: ModelConfig | null, change: (saved: ModelConfig[]) => ModelConfig[]): Promise<void> {
    return this.#inTurn(async () => {
      const model = use ?? this.#model;
      // Another window may have saved one since.
      const before = await this.#load("settings.json", settingsSchema);
      const saved = change(before ? withModel(before.saved, before.model) : []);
      await this.#save("settings.json", { model, saved });
      this.#model = model;
      this.#saved = saved;
    });
  }

  project(root: string): ProjectRecord {
    return this.#projects.get(root) ?? { trusted: false, rules: { allow: [], deny: [] }, hooks: [], sandbox: NO_SANDBOX };
  }

  updateProject(root: string, change: (record: ProjectRecord) => ProjectRecord): Promise<void> {
    return this.#inTurn(async () => {
      // Another window may be a process of its own and have saved since.
      await this.#loadProjects();
      const next = new Map(this.#projects).set(root, change(this.project(root)));
      await this.#save("projects.json", Object.fromEntries(next));
      this.#projects = next;
    });
  }

  /** The MCP servers the user added, without their secrets. */
  get mcpServers(): readonly McpServerConfig[] {
    return this.#mcpServers;
  }

  updateMcpServers(change: (servers: McpServerConfig[]) => McpServerConfig[]): Promise<void> {
    return this.#inTurn(async () => {
      const next = change(await this.#load("mcp.json", serversSchema) ?? []);
      await this.#save("mcp.json", next);
      this.#mcpServers = next;
    });
  }

  /** Folders opened lately, the newest first. Read each time: another window may have added one. */
  recentFolders(): Promise<string[]> {
    return this.#inTurn(async () => await this.#load("recent.json", recentSchema) ?? []);
  }

  addRecentFolder(root: string): Promise<void> {
    return this.#changeRecent((folders) => [root, ...folders.filter((other) => other !== root)].slice(0, MAX_RECENT));
  }

  forgetRecentFolder(root: string): Promise<void> {
    return this.#changeRecent((folders) => folders.filter((other) => other !== root));
  }

  #changeRecent(change: (folders: string[]) => string[]): Promise<void> {
    return this.#inTurn(async () => {
      await this.#save("recent.json", change(await this.#load("recent.json", recentSchema) ?? []));
    });
  }

  /** What the window wants to find again. It is never used to decide what is allowed. */
  windowMemory(): Promise<Record<string, unknown>> {
    return this.#inTurn(async () => await this.#load("window.json", windowSchema) ?? {});
  }

  saveWindowMemory(key: string, value: unknown): Promise<void> {
    return this.#inTurn(async () => {
      const all = new Map(Object.entries(await this.#load("window.json", windowSchema) ?? {}));
      all.delete(key); // So that it moves to the end, where the newest are.
      if (value !== null && value !== undefined) all.set(key, value);
      await this.#save("window.json", Object.fromEntries([...all].slice(-MAX_WINDOW_KEYS)));
    });
  }

  async #loadProjects(): Promise<void> {
    const projects = await this.#load("projects.json", projectsSchema);
    this.#projects = new Map(Object.entries(projects ?? {}));
  }

  async #load<T>(name: string, schema: z.ZodType<T>): Promise<T | null> {
    const file = path.join(this.dataDir, name);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if (errnoOf(error) === "ENOENT") return null;
      throw error;
    }
    try {
      return schema.parse(JSON.parse(text));
    } catch {
      // Defaults are the safe side (nothing is trusted). Keep the file for the user.
      console.error(`Khula: ${name} is damaged. It was kept as ${name}.damaged and the defaults apply.`);
      await rename(file, `${file}.damaged`);
      return null;
    }
  }

  #save(name: string, value: unknown): Promise<void> {
    return writeAtomic(path.join(this.dataDir, name), `${JSON.stringify(value, null, 2)}\n`, 0o600);
  }

  #inTurn<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(task);
    this.#queue = result.catch(() => {});
    return result;
  }
}

/** The list with this model in its place, or at the end. */
function withModel(saved: readonly ModelConfig[], model: ModelConfig): ModelConfig[] {
  const at = saved.findIndex((other) => sameModel(other, model));
  return at < 0 ? [...saved, model].slice(-MAX_MODELS) : saved.map((other, i) => (i === at ? model : other));
}
