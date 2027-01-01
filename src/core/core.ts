import { homedir } from "node:os";
import path from "node:path";
import { CoreError, type Method, type Methods, type ProjectInfo, type Settings } from "../shared/protocol.ts";
import { findSkills } from "./agent/skills.ts";
import { childEnv, terminalEnv } from "./child-env.ts";
import type { Client, ClientHub } from "./clients.ts";
import type { AgentDeps, AgentService } from "./interfaces.ts";
import { applyToFiles, planFiles } from "./workspace/edits.ts";
import { formatWithProject } from "./workspace/format.ts";
import { Drafts } from "./drafts.ts";
import { LanguageService } from "./lsp/index.ts";
import { McpService } from "./mcp/index.ts";
import { Project } from "./project.ts";
import { checkModel } from "./providers/check.ts";
import { listModels } from "./providers/index.ts";
import { ProviderError } from "./providers/types.ts";
import { sandboxStatus, setWindowsAccess } from "./sandbox/index.ts";
import { makeSample } from "./sample.ts";
import { paramSchemas } from "./schemas.ts";
import type { KeyRing } from "./secrets.ts";
import type { StateStore } from "./state.ts";
import { readPage } from "./web/page.ts";
import { NO_REPO, Terminals } from "./workspace/index.ts";

const DAY_MS = 86_400_000;

export interface CoreOptions {
  state: StateStore;
  keys: KeyRing;
  hub: ClientHub;
  createAgent: (deps: AgentDeps) => AgentService;
  onProjectOpened?: (root: string) => void;
  /** Where the sample project goes. Default: in the user's home folder. */
  sampleDir?: string;
  /** Default: those in the user's home folder. */
  personalSkills?: string[];
}

const MAX_AGENTS = 20;

type SessionMethod = Extract<Method, `session.${string}`>;
type Handlers = {
  [K in Exclude<Method, SessionMethod>]: (params: Methods[K][0], client: Client) => Methods[K][1] | Promise<Methods[K][1]>;
};

/** Everything a client can ask for, independent of how the request arrived. */
export class Core {
  readonly #options: CoreOptions;
  readonly #terminals = new Terminals(terminalEnv);
  readonly #agent: AgentService;
  readonly #personalSkills: readonly string[];
  readonly #mcp: McpService;
  #project: Project | null = null;
  /** Of the open project. Starts nothing by itself. */
  #language: LanguageService | null = null;
  #drafts: Drafts | null = null;
  #opening: Promise<unknown> = Promise.resolve();

  constructor(options: CoreOptions) {
    this.#options = options;
    this.#personalSkills = options.personalSkills ?? [".agents", ".claude"].map((name) => path.join(homedir(), name, "skills"));
    this.#mcp = new McpService({
      state: options.state,
      keys: options.keys,
      emit: options.hub.emit,
      childEnv,
      getRoot: () => (this.#project?.trusted ? this.#project.root : null),
    });
    this.#agent = options.createAgent({
      dataDir: options.state.dataDir,
      emit: options.hub.emit,
      secrets: options.keys,
      getModel: () => options.state.model,
      getLimits: () => options.state.limits,
      getProject: () => this.#project?.info() ?? null,
      getWorkspace: () => this.#project?.files ?? null,
      addAllowRule: async (pattern) => {
        await options.state.updateProject(this.#open().root, (record) => ({
          ...record,
          rules: { ...record.rules, allow: [...new Set([...record.rules.allow, pattern])] },
        }));
      },
      mcp: this.#mcp,
      checkFile: (path) => (this.#project?.trusted ? this.#language?.check(path) ?? null : null),
      readPage,
      outsideAgent: (name) => {
        const config = options.state.outsideAgents.find((agent) => agent.name === name);
        if (!config) return null;
        const { values, missing } = options.keys.forAgent(config);
        return { command: config.command, args: config.args, env: config.env, secrets: values, missingSecrets: missing };
      },
      personalSkills: this.#personalSkills,
      childEnv,
    });
    void this.#deleteOld();
    setInterval(() => void this.#deleteOld(), DAY_MS / 2).unref();
  }

  async #deleteOld(): Promise<void> {
    const { keepDays } = this.#options.state.limits;
    if (keepDays === null) return;
    await this.#agent.oldSessions(keepDays, true).catch((error: unknown) => console.error("Old sessions could not be deleted.", error));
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

  /** Terminals and open documents end with their client, which has no way to find them again. */
  clientLeft(client: Client): void {
    this.#language?.clientLeft(client);
    this.#terminals.killAll(client);
  }

  openProject(input: string): Promise<ProjectInfo> {
    const result = this.#opening.then(async () => {
      const root = await Project.locate(input);
      if (this.#project?.root === root) return this.#project.info(); // A window was reloaded.
      const next = Project.open(root, this.#options.state, {
        childEnv,
        onChange: (paths) => {
          this.#options.hub.emit("fs.changed", { paths });
          language.filesChanged(paths);
        },
      });
      const language = new LanguageService({
        root, childEnv, own: this.#options.state.languageServers, emit: this.#options.hub.emit, normalise: (path) => next.files.guard.normalise(path),
      });
      try {
        await this.#stopWork();
      } catch (error) {
        next.close();
        throw error;
      }
      this.#project?.close();
      this.#language?.stop(); // Again: a window may just have opened a file.
      this.#project = next;
      this.#language = language;
      language.configure(this.#options.state.languageServers); // They may have changed while the last project closed.
      this.#drafts = new Drafts(this.#options.state.dataDir, root);
      this.#options.onProjectOpened?.(root);
      // Only a convenience: the folder is open, whether or not this can be saved.
      await this.#options.state.addRecentFolder(root).catch((error: unknown) => console.error("The list of recent folders could not be saved.", error));
      void this.#mcp.sync().catch(() => {});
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
      this.#language?.stop();
      this.#project = this.#language = null;
      await this.#mcp.sync(); // Without a project, this ends what a change just now has started.
    }
  }

  async #stopWork(): Promise<void> {
    this.#terminals.killAll();
    this.#language?.stop();
    await Promise.all([this.#agent.shutdown(), this.#mcp.stop()]);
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

  /** Language servers read the project's settings, and can run programs that those name. */
  #languages(): LanguageService {
    this.#trusted();
    return this.#language!;
  }

  #settings(): Settings {
    const { state, keys } = this.#options;
    return { model: state.model, savedModels: [...state.savedModels], keyedServers: keys.servers(), keysPersisted: keys.persisted, limits: state.limits, languageServers: [...state.languageServers],
      outsideAgents: state.outsideAgents.map((config) => ({ config, missingSecrets: keys.forAgent(config).missing })) };
  }

  readonly #handlers: Handlers = {
    "project.get": () => this.#project?.info() ?? null,
    "project.open": ({ root }) => this.openProject(root),
    "project.sample": async () => {
      const { root, created } = await makeSample(this.#options.sampleDir);
      // Khula wrote every file of it just now. A folder that was there before may hold anything.
      if (created) await this.#options.state.updateProject(await Project.locate(root), (record) => ({ ...record, trusted: true }));
      return this.openProject(root);
    },
    "project.recent": () => this.#options.state.recentFolders(),
    "project.forgetRecent": async ({ root }) => {
      await this.#options.state.forgetRecentFolder(root);
      return this.#options.state.recentFolders();
    },
    "project.trust": async ({ trusted }) => {
      const project = this.#open();
      await this.#options.state.updateProject(project.root, (record) => ({ ...record, trusted }));
      // Withdrawing trust also ends what it had allowed to start.
      if (!trusted && project === this.#project) await this.#stopWork();
      await this.#mcp.sync();
      return project.info();
    },
    "project.setRules": async (rules) => {
      const project = this.#open();
      await this.#options.state.updateProject(project.root, (record) => ({ ...record, rules }));
      return project.info();
    },

    "project.setHooks": async (hooks) => {
      const project = this.#open();
      await this.#options.state.updateProject(project.root, (record) => ({ ...record, hooks }));
      return project.info();
    },
    "project.sandbox": () => sandboxStatus(),
    "project.setSandbox": async (sandbox) => {
      const project = this.#open();
      if (sandbox.on) {
        const { problem } = await sandboxStatus();
        if (problem) throw new CoreError("failed", problem);
        if (project.info().tooWide) throw new CoreError("bad-request", "This folder holds far more than one project, so a sandbox would protect little. Open the folder of one project.");
      }
      if (sandbox.on !== project.info().sandbox.on) await setWindowsAccess(project.root, this.#options.state.dataDir, sandbox.on);
      await this.#options.state.updateProject(project.root, (record) => ({ ...record, sandbox }));
      return project.info();
    },
    "project.skills": async () => {
      const project = this.#project;
      const found = await findSkills({ personal: this.#personalSkills, project: project?.trusted ? project.root : null });
      return found.map(({ dir: _, ...skill }) => skill);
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
    "search.replace": async ({ replacement, ...query }) => {
      const { files } = this.#open();
      const { edits, truncated } = await files.searchReplace(query, replacement);
      const planned = Map.groupBy(edits, (edit) => edit.path);
      return { truncated, ...await planFiles(files, planned) };
    },
    "edits.apply": ({ files }) => applyToFiles(this.#open().files, files),
    "search.files": ({ query }) => this.#open().files.searchFiles(query),

    "git.status": () => {
      const project = this.#open();
      return project.trusted ? project.git.status() : NO_REPO;
    },
    "git.diff": ({ path, staged }) => this.#trusted().git.diff(path, staged),
    "git.stage": ({ paths }) => this.#trusted().git.stage(paths),
    "git.unstage": ({ paths }) => this.#trusted().git.unstage(paths),
    "git.commit": ({ message }) => this.#trusted().git.commit(message),
    "git.init": () => this.#trusted().git.init(),
    "git.branches": () => this.#trusted().git.branches(),
    "git.switch": ({ name, create }) => this.#trusted().git.switch(name, create),
    "git.push": () => this.#trusted().git.push(),
    "git.pull": ({ merge }) => this.#trusted().git.pull(merge),
    "git.log": ({ path, skip }) => this.#trusted().git.log(path, skip),
    "git.show": ({ id }) => this.#trusted().git.show(id),
    "git.commitDiff": ({ id, path }) => this.#trusted().git.commitDiff(id, path),
    "git.take": ({ path, side }) => this.#trusted().git.take(path, side),
    "git.continue": () => this.#trusted().git.continue(),
    "git.abort": () => this.#trusted().git.abort(),
    "git.discard": ({ paths }) => this.#trusted().git.discard(paths),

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

    "lsp.open": ({ path, content }, client) => {
      this.#languages().open(client, path, content);
      return null;
    },
    "lsp.change": ({ path, content }, client) => {
      this.#languages().change(client, path, content);
      return null;
    },
    "lsp.close": ({ path }, client) => {
      this.#open();
      this.#language?.close(client, path);
      return null;
    },
    "lsp.completion": ({ path, position, trigger }, client) => this.#languages().completion(client, path, position, trigger),
    "lsp.hover": ({ path, position }, client) => this.#languages().hover(client, path, position),
    "lsp.definition": ({ path, position }) => this.#languages().definition(path, position),
    "lsp.references": ({ path, position }) => this.#languages().references(path, position),
    "lsp.signature": ({ path, position }, client) => this.#languages().signature(client, path, position),
    "lsp.rename": async ({ path, position, newName }) => {
      const service = this.#languages();
      const project = this.#open();
      const planned = await service.rename(path, position, newName);
      const { files, skipped } = await planFiles(project.files, planned, (file, content) => (service.textOf(file) ?? content) === content);
      // Half a rename would break the program.
      if (skipped.length > 0) {
        throw new CoreError("conflict", `${skipped[0]} has changes that are not saved, or cannot be edited, so nothing was renamed.`);
      }
      return { files };
    },
    "lsp.format": async ({ path, content, tabSize, insertSpaces }, client) => {
      const project = this.#trusted();
      const file = project.files.guard.normalise(path);
      return await formatWithProject(project.root, file, content, childEnv)
        ?? this.#languages().format(client, file, content, { tabSize, insertSpaces });
    },
    "lsp.status": () => {
      this.#open();
      return this.#language!.status();
    },

    "mcp.list": () => this.#mcp.list(),
    "mcp.save": ({ config, secrets }) => this.#mcp.save(config, secrets),
    "mcp.remove": ({ name }) => this.#mcp.remove(name),
    "mcp.reconnect": ({ name }) => this.#mcp.reconnect(name),
    "mcp.signIn": ({ name }) => this.#mcp.signIn(name),
    "mcp.signOut": ({ name }) => this.#mcp.signOut(name),

    "draft.save": async ({ path, content, version }) => {
      const { guard } = this.#open().files;
      await this.#drafts!.save(guard.normalise(path), content, version);
      return null;
    },
    "draft.drop": async ({ path }) => {
      const { guard } = this.#open().files;
      await this.#drafts!.drop(guard.normalise(path));
      return null;
    },
    "draft.list": () => {
      this.#open();
      return this.#drafts!.list();
    },

    "window.load": () => this.#options.state.windowMemory(),
    "window.save": async ({ key, value }) => {
      await this.#options.state.saveWindowMemory(key, value);
      return null;
    },

    "settings.get": () => this.#settings(),
    "settings.setModel": async (model) => {
      await this.#options.state.setModel(model);
      return this.#settings();
    },
    "settings.models": async ({ provider, baseUrl }) => {
      try {
        const config = { provider, model: "", ...(baseUrl ? { baseUrl } : {}) };
        return await listModels(config, this.#options.keys.get(config));
      } catch (error) {
        throw error instanceof ProviderError ? new CoreError("failed", error.message) : error;
      }
    },
    "settings.forgetModel": async (model) => {
      await this.#options.state.forgetModel(model);
      return this.#settings();
    },
    "settings.checkModel": (model) => checkModel(model, this.#options.keys.get(model)),
    "settings.setLimits": async (limits) => {
      await this.#options.state.setLimits(limits);
      await this.#deleteOld();
      return this.#settings();
    },
    "settings.setLanguageServers": async (servers) => {
      await this.#options.state.setLanguageServers(servers);
      this.#language?.configure(this.#options.state.languageServers);
      return this.#settings();
    },
    "settings.saveAgent": async ({ config, secrets = {} }) => {
      const { state, keys } = this.#options;
      const isNew = !state.outsideAgents.some(({ name }) => name === config.name);
      if (isNew && state.outsideAgents.some(({ name }) => name.toLowerCase() === config.name.toLowerCase())) throw new CoreError("bad-request", "Another agent has almost the same name.");
      if (isNew && state.outsideAgents.length >= MAX_AGENTS) throw new CoreError("bad-request", `There can be at most ${MAX_AGENTS} agents.`);
      // First, so that a crash in between cannot leave secrets behind for a changed program.
      await keys.dropAgent(config.name, config);
      await state.updateOutsideAgents((agents) => agents.some(({ name }) => name === config.name)
        ? agents.map((agent) => (agent.name === config.name ? config : agent)) : [...agents, config]);
      await keys.setAgent(config, secrets);
      await this.#agent.outsideAgentChanged(config.name);
      return this.#settings();
    },
    "settings.removeAgent": async ({ name }) => {
      const { state, keys } = this.#options;
      if (!state.outsideAgents.some((agent) => agent.name === name)) throw new CoreError("not-found", `There is no agent "${name}".`);
      await state.updateOutsideAgents((agents) => agents.filter((agent) => agent.name !== name));
      await keys.dropAgent(name);
      await this.#agent.outsideAgentChanged(name);
      return this.#settings();
    },
    "settings.countOld": async ({ days }) => ({ count: await this.#agent.oldSessions(days, false) }),
    "settings.setKey": async ({ provider, baseUrl, key }) => {
      await this.#options.keys.setFor({ provider, ...(baseUrl ? { baseUrl } : {}) }, key);
      return this.#settings();
    },
  };
}
