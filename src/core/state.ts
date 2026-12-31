import { chmod, mkdir, readFile, realpath, rename } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { APP_ID, APP_NAME, type ModelConfig, type PermissionRules } from "../shared/protocol.ts";
import { modelConfigSchema, rulesSchema } from "./schemas.ts";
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
}

const settingsSchema = z.object({ model: modelConfigSchema });
const projectsSchema = z.record(z.string(), z.object({ trusted: z.boolean(), rules: rulesSchema }));

/**
 * What Khula remembers, in the user's data folder and never in a project: a
 * project must not be able to declare itself trusted or bring its own rules.
 */
export class StateStore {
  readonly dataDir: string;
  #model: ModelConfig = DEFAULT_MODEL;
  #projects = new Map<string, ProjectRecord>();
  #queue: Promise<unknown> = Promise.resolve();

  private constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  static async open(dir: string): Promise<StateStore> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700); // It may have existed with a wider mode.
    const store = new StateStore(await realpath(dir));
    store.#model = (await store.#load("settings.json", settingsSchema))?.model ?? DEFAULT_MODEL;
    await store.#loadProjects();
    return store;
  }

  get model(): ModelConfig {
    return this.#model;
  }

  setModel(model: ModelConfig): Promise<void> {
    return this.#inTurn(async () => {
      await this.#save("settings.json", { model });
      this.#model = model;
    });
  }

  project(root: string): ProjectRecord {
    return this.#projects.get(root) ?? { trusted: false, rules: { allow: [], deny: [] } };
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
