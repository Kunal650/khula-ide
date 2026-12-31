import { CoreError, type Method, type Methods, type ProjectInfo, type Settings } from "../shared/protocol.ts";
import { childEnv } from "./child-env.ts";
import type { Client, ClientHub } from "./clients.ts";
import type { AgentDeps, AgentService } from "./interfaces.ts";
import { Project } from "./project.ts";
import { paramSchemas } from "./schemas.ts";
import type { KeyRing } from "./secrets.ts";
import type { StateStore } from "./state.ts";
import { NO_REPO, Terminals } from "./workspace/index.ts";

export interface CoreOptions {
  state: StateStore;
  keys: KeyRing;
  hub: ClientHub;
  createAgent: (deps: AgentDeps) => AgentService;
  onProjectOpened?: (root: string) => void;
}

type SessionMethod = Extract<Method, `session.${string}`>;
type Handlers = {
  [K in Exclude<Method, SessionMethod>]: (params: Methods[K][0], client: Client) => Methods[K][1] | Promise<Methods[K][1]>;
};

/** Everything a client can ask for, independent of how the request arrived. */
export class Core {
  readonly #options: CoreOptions;
  readonly #terminals = new Terminals(childEnv);
  readonly #agent: AgentService;
  #project: Project | null = null;
  #opening: Promise<unknown> = Promise.resolve();

  constructor(options: CoreOptions) {
    this.#options = options;
    this.#agent = options.createAgent({
      dataDir: options.state.dataDir,
      emit: options.hub.emit,
      secrets: options.keys,
      getModel: () => options.state.model,
      getProject: () => this.#project?.info() ?? null,
      getWorkspace: () => this.#project?.files ?? null,
      addAllowRule: async (pattern) => {
        await options.state.updateProject(this.#open().root, (record) => ({
          ...record,
          rules: { ...record.rules, allow: [...new Set([...record.rules.allow, pattern])] },
        }));
      },
      childEnv,
    });
  }

  /** Checks the parameters and runs one method. Throws CoreError for expected failures. */
  async call(method: string, params: unknown, client: Client): Promise<unknown> {
    if (!Object.hasOwn(paramSchemas, method)) throw new CoreError("bad-request", "Unknown method.");
    const known = method as Method;
    const parsed = paramSchemas[known].safeParse(params ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue?.path.join(".");
      throw new CoreError("bad-request", `${where ? `${where}: ` : ""}${issue?.message ?? "Invalid parameters."}`);
    }
    // The schema of a method and its handler have the same type by construction.
    type AnyHandler = (params: unknown, client: Client) => unknown;
    const handler = known.startsWith("session.")
      ? (this.#agent[known as SessionMethod] as AnyHandler).bind(this.#agent)
      : (this.#handlers[known as keyof Handlers] as AnyHandler);
    return (await handler(parsed.data, client)) ?? null;
  }

  /** Terminals end with their client, which has no way to find them again. */
  clientLeft(client: Client): void {
    this.#terminals.killAll(client);
  }

  openProject(input: string): Promise<ProjectInfo> {
    const result = this.#opening.then(async () => {
      const root = await Project.locate(input);
      if (this.#project?.root === root) return this.#project.info(); // A window was reloaded.
      const next = Project.open(root, this.#options.state, {
        childEnv,
        onChange: (paths) => this.#options.hub.emit("fs.changed", { paths }),
      });
      try {
        await this.#stopWork();
      } catch (error) {
        next.close();
        throw error;
      }
      this.#project?.close();
      this.#project = next;
      this.#options.onProjectOpened?.(root);
      return next.info();
    });
    this.#opening = result.catch(() => {});
    return result;
  }

  async shutdown(): Promise<void> {
    try {
      await this.#stopWork();
    } finally {
      this.#project?.close();
      this.#project = null;
    }
  }

  async #stopWork(): Promise<void> {
    this.#terminals.killAll();
    await this.#agent.shutdown();
  }

  #open(): Project {
    if (!this.#project) throw new CoreError("no-project", "Open a project first.");
    return this.#project;
  }

  /** For whatever can run programs that the project itself provides. */
  #trusted(): Project {
    const project = this.#open();
    if (!project.trusted) {
      throw new CoreError("untrusted", "This project is in restricted mode. Trust it to use commands, the terminal and Git.");
    }
    return project;
  }

  #settings(): Settings {
    const { state, keys } = this.#options;
    return { model: state.model, hasKey: keys.hasKey(), keysPersisted: keys.persisted };
  }

  readonly #handlers: Handlers = {
    "project.get": () => this.#project?.info() ?? null,
    "project.open": ({ root }) => this.openProject(root),
    "project.trust": async ({ trusted }) => {
      const project = this.#open();
      await this.#options.state.updateProject(project.root, (record) => ({ ...record, trusted }));
      // Withdrawing trust also ends what it had allowed to start.
      if (!trusted && project === this.#project) await this.#stopWork();
      return project.info();
    },
    "project.setRules": async (rules) => {
      const project = this.#open();
      await this.#options.state.updateProject(project.root, (record) => ({ ...record, rules }));
      return project.info();
    },

    "fs.list": ({ path }) => this.#open().files.list(path),
    "fs.read": ({ path }) => this.#open().files.read(path),
    "fs.write": ({ path, content, baseVersion }) => this.#open().files.write(path, content, baseVersion),
    "fs.create": ({ path, type }) => this.#open().files.create(path, type),
    "fs.rename": ({ from, to }) => this.#open().files.rename(from, to),
    "fs.delete": async ({ path }) => {
      await this.#open().files.delete(path);
      return null;
    },

    "search.text": (query) => this.#open().files.searchText(query),
    "search.files": ({ query }) => this.#open().files.searchFiles(query),

    "git.status": () => {
      const project = this.#open();
      return project.trusted ? project.git.status() : NO_REPO;
    },
    "git.diff": ({ path, staged }) => this.#trusted().git.diff(path, staged),
    "git.stage": ({ paths }) => this.#trusted().git.stage(paths),
    "git.unstage": ({ paths }) => this.#trusted().git.unstage(paths),
    "git.commit": ({ message }) => this.#trusted().git.commit(message),

    "terminal.create": ({ cols, rows }, client) => {
      const project = this.#trusted();
      return this.#terminals.create(client, project.root, cols, rows, () => project === this.#project && project.trusted);
    },
    "terminal.write": ({ id, data }, client) => {
      this.#trusted();
      this.#terminals.write(client, id, data);
      return null;
    },
    "terminal.resize": ({ id, cols, rows }, client) => {
      this.#terminals.resize(client, id, cols, rows);
      return null;
    },
    "terminal.close": ({ id }, client) => {
      this.#terminals.close(client, id);
      return null;
    },

    "settings.get": () => this.#settings(),
    "settings.setModel": async (model) => {
      await this.#options.state.setModel(model);
      return this.#settings();
    },
    "settings.setKey": async ({ provider, key }) => {
      await this.#options.keys.set(provider, key);
      return this.#settings();
    },
  };
}
