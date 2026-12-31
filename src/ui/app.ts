/** Actions on the project as a whole, and what happens when the core (re)connects. */
import type { GitStatus, ProjectInfo } from "../shared/protocol.ts";
import { debounce } from "./lib/dom.ts";
import { errorCode, errorText, rpc } from "./lib/rpc.ts";
import { load, save } from "./lib/storage.ts";
import { toast, toastError } from "./parts/toast.ts";
import { clearSession, listenToSession, restoreSession, trustChange } from "./session.ts";
import { filesChanged, projectSwitched, reconnected, store } from "./state.ts";

export const recentFolders = (): string[] => load<string[]>("recent", []);

export function forgetRecent(root: string): void {
  save("recent", recentFolders().filter((other) => other !== root));
}

/** Set by the editor: asks about unsaved files, and says whether to go on. */
export const guards = { mayLeaveProject: async (): Promise<boolean> => true };

async function enter(project: ProjectInfo): Promise<void> {
  save("recent", [project.root, ...recentFolders().filter((root) => root !== project.root)].slice(0, 8));
  clearSession();
  store.set({ project, git: null, gitError: null, loaded: true });
  document.title = `${project.name} \u2013 Khula`;
  projectSwitched.emit();
  await Promise.all([refreshGit(), restoreSession()]);
}

/** Throws when the folder cannot be opened, so the form can show why. */
export async function openProject(root: string): Promise<void> {
  if (store.state.project && store.state.project.root !== root && !(await guards.mayLeaveProject())) return;
  await enter(await rpc.call("project.open", { root }));
}

export async function setTrust(trusted: boolean): Promise<void> {
  try {
    const answer = rpc.call("project.trust", { trusted });
    trustChange.saved = answer.catch(() => {});
    const project = await answer;
    store.set({ project });
    toast(trusted ? "Folder trusted. Commands, terminal and Git are on." : "Restricted mode is on.");
    await refreshGit();
  } catch (error) {
    toastError(error);
  }
}

export async function refreshGit(): Promise<void> {
  if (!store.state.project?.trusted) return store.set({ git: null, gitError: null });
  try {
    setGit(await rpc.call("git.status", {}));
  } catch (error) {
    if (rpc.ready) store.set({ git: null, gitError: errorText(error) });
  }
}

export const setGit = (git: GitStatus): void => store.set({ git, gitError: null });

async function onReady(): Promise<void> {
  try {
    const before = store.state.project;
    let [project, settings] = await Promise.all([rpc.call("project.get", {}), rpc.call("settings.get", {})]);
    store.set({ settings });
    // A restarted core has no project: put back the one this window was showing.
    if (!project && before) {
      try { project = await rpc.call("project.open", { root: before.root }); } catch (error) {
        if (errorCode(error) !== "not-found") throw error;
      }
    }
    if (project && project.root === before?.root) {
      store.set({ project });
      reconnected.emit();
      await Promise.all([refreshGit(), restoreSession()]);
    } else if (project) {
      await enter(project);
    } else {
      store.set({ project: null, loaded: true });
      projectSwitched.emit();
    }
  } catch (error) {
    if (rpc.ready) toastError(error);
  }
}

export function startApp(): void {
  listenToSession();
  const gitSoon = debounce(300, () => void refreshGit());
  rpc.on("fs.changed", ({ paths }) => {
    filesChanged.emit(paths);
    gitSoon();
  });
  // Git can also change outside the window, for example a commit in another terminal.
  window.addEventListener("focus", gitSoon);
  let running = false;
  store.watch((s) => [s.session?.running ?? false], (now) => {
    if (running && !now) gitSoon();
    running = now;
  });
  rpc.connection.on((connection) => {
    store.set({ connection });
    if (connection.status === "ready") void onReady();
  });
  rpc.start();
}
