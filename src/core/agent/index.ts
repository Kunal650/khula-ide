import { rm } from "node:fs/promises";
import type { AgentDeps, AgentService } from "../interfaces.ts";
import { CoreError } from "../../shared/protocol.ts";
import { createProvider } from "../providers/index.ts";
import type { ProviderFactory } from "../providers/types.ts";
import { AgentSession } from "./session.ts";
import { findOldSessions, listSessions, loadSession, newSession, sessionDir } from "./store.ts";

export interface AgentServiceOptions {
  /** Replaces the real model providers, for tests. */
  providerFactory?: ProviderFactory;
  /** Model requests in one turn before it pauses. */
  maxModelCalls?: number;
}

export function createAgentService(deps: AgentDeps, opts: AgentServiceOptions = {}): AgentService {
  /** Sessions in memory. Two requests for one id must share one object. */
  const open = new Map<string, Promise<AgentSession>>();

  const root = (): string => {
    const project = deps.getProject();
    if (!project) throw new CoreError("no-project", "Open a project first.");
    return project.root;
  };
  const make = (projectRoot: string, data = newSession()): AgentSession =>
    new AgentSession({
      deps,
      providerFactory: opts.providerFactory ?? createProvider,
      maxModelCalls: opts.maxModelCalls ?? 200,
      root: projectRoot,
      data,
    });

  const get = (id: string): Promise<AgentSession> => {
    const projectRoot = root();
    // Also checks the id, so it is safe as a key and in a path.
    const dir = sessionDir(deps.dataDir, projectRoot, id);
    let session = open.get(dir);
    if (!session) {
      session = loadSession(dir).then((data) => make(projectRoot, data));
      open.set(dir, session);
      session.catch(() => open.delete(dir));
    }
    return session;
  };

  return {
    "session.list": async ({ query }) => listSessions(deps.dataDir, root(), query),
    "session.create": async ({ agent }) => {
      const projectRoot = root();
      if (agent !== undefined) {
        if (!deps.outsideAgent(agent)) throw new CoreError("not-found", `There is no agent "${agent}" in Settings.`);
        if (!deps.getProject()?.trusted) throw new CoreError("untrusted", "Other agents run only in projects you have marked as trusted.");
      }
      const session = make(projectRoot, newSession(agent));
      open.set(session.dir, Promise.resolve(session));
      await session.save();
      return session.state();
    },
    "session.open": async ({ id }) => (await get(id)).state(),
    "session.delete": async ({ id }) => {
      const dir = sessionDir(deps.dataDir, root(), id);
      const session = await open.get(dir)?.catch(() => null);
      open.delete(dir);
      await session?.close({ remove: true });
      // Not loaded, which must also work for a damaged session.
      await rm(dir, { recursive: true, force: true });
      return null;
    },
    "session.setMode": async ({ id, mode }) => {
      await (await get(id)).setMode(mode);
      return null;
    },
    "session.send": async ({ id, text, images, files }) => {
      await (await get(id)).send(text, images, files);
      return null;
    },
    "session.image": async ({ id, image }) => (await get(id)).image(image),
    "session.stop": async ({ id }) => {
      await (await get(id)).stop();
      return null;
    },
    "session.stopProcess": async ({ id, process }) => {
      await (await get(id)).stopProcess(process);
      return null;
    },
    "session.reply": async ({ id, requestId, reply }) => {
      (await get(id)).reply(requestId, reply);
      return null;
    },
    "session.undo": async ({ id, scope }) => ({ restored: await (await get(id)).undo(scope) }),
    "session.activity": async ({ id }) => (await get(id)).log.read(),
    outsideAgentChanged: async (name) => {
      const sessions = await Promise.allSettled(open.values());
      await Promise.all(sessions.map((s) => (s.status === "fulfilled" && s.value.data.outside?.name === name ? s.value.endOutside() : null)));
    },
    oldSessions: async (days, remove) => {
      // One that is open here is in use, however long it has been quiet.
      let count = 0;
      for (const dir of await findOldSessions(deps.dataDir, days)) {
        if (open.has(dir)) continue;
        if (remove) await rm(dir, { recursive: true, force: true });
        count++;
      }
      return count;
    },
    shutdown: async () => {
      const sessions = await Promise.allSettled(open.values());
      open.clear();
      await Promise.all(sessions.map((s) => (s.status === "fulfilled" ? s.value.close({ remove: false }) : null)));
    },
  };
}
