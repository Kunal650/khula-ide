/** What needs permission: editing a file, running a command and using a tool of an MCP server. */
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AgentDeps, McpTool, Workspace } from "../interfaces.ts";
import {
  CoreError,
  type AgentMode, type DiffHunk, type PermissionReply, type PermissionRequest, type ProjectInfo,
} from "../../shared/protocol.ts";
import { DEFAULT_TIMEOUT_S, runCommand } from "./command.ts";
import { applyHunks, diffHunks, hunkText, replaceOnce, resolveForWrite } from "./edits.ts";
import { canSaveAsRule, deniedBy, isAllowed, isMcpAllowed, mcpDeniedBy, mcpRule, webDeniedBy, webRule, isWebAllowed } from "./rules.ts";
import { parseWebUrl } from "../web/address.ts";
import type { WebPage } from "../web/page.ts";
import { checkEdit } from "./check.ts";
import { holdsPrivateKey, isSecretFile } from "../../shared/secret-files.ts";
import { runEditHooks } from "./hooks.ts";
import { inSandbox, type Launch, sandboxStatus } from "../sandbox/index.ts";
import { watchForGit } from "../sandbox/new-git.ts";
import type { Processes, Reading } from "./processes.ts";
import { numbered, type ToolInput } from "./tools.ts";

export interface Outcome {
  status: "done" | "error" | "denied";
  output: string;
}

type Unsent<T> = T extends unknown ? Omit<T, "id" | "sessionId"> : never;
export type Question = Unsent<PermissionRequest>;

/** What the actions need from the session they run in. */
export interface ActionHost {
  readonly deps: AgentDeps;
  readonly signal: AbortSignal;
  project(): ProjectInfo;
  workspace(): Workspace;
  mode(): AgentMode;
  switchMode(mode: AgentMode): Promise<void>;
  ask(question: Question): Promise<PermissionReply>;
  /** Where the conversation is sent, for people. */
  modelServer(): string;
  /** Records a decision that was made without asking. */
  decided(decision: "allow" | "deny", by: string, what: string): Promise<void>;
  notice(level: "info" | "error", text: string): Promise<void>;
  /** Records that a command of the person ran by itself. */
  ran(what: string, detail: unknown): Promise<void>;
  /** Records that an MCP server is about to receive this input. */
  sending(tool: McpTool, input: unknown): Promise<void>;
  /** Keeps the original (null: there was none) unless it is kept already. */
  checkpoint(path: string, original: Uint8Array | null): Promise<{ discard(): Promise<void> }>;
}

const denied = (output: string): Outcome => ({ status: "denied", output });
const PLAN_REFUSAL =
  "Refused: the mode is \"plan\", so nothing may be changed yet. Present a plan with propose_plan and wait for approval.";
const STOPPED = "The person stopped the turn before this was done.";

function deniedByPerson(what: string, reply: PermissionReply): Outcome {
  const feedback = reply.feedback?.trim();
  return denied(feedback
    ? `The person denied this ${what} and said: ${feedback}`
    : `The person denied this ${what}. Nothing was changed.`);
}

/** Decides by rules, trust and mode, and otherwise asks. Null means: go ahead. */
async function permit(host: ActionHost, action: {
  /** For the log and for the model. */
  what: string;
  noun: string;
  question(): Question;
  deniedBy(): string | undefined;
  isAllowed(): boolean;
  saveRule(): Promise<void>;
  /** It only reads, so it is also of use for making a plan. */
  whilePlanning?: boolean;
}): Promise<Outcome | null> {
  /** Checked before asking, and again after: rules can change in between. */
  const refusal = async (): Promise<Outcome | null> => {
    const rule = action.deniedBy();
    const [by, text] = rule !== undefined
      ? [`deny rule "${rule}"`, `Refused: the person's rules deny this ${action.noun} (rule: ${rule}). Do not try to get around the rule.`]
      : !host.project().trusted
        ? ["untrusted project", `Refused: a ${action.noun} cannot run because the person has not marked this project as trusted.`]
        : host.mode() === "plan" && !action.whilePlanning
          ? ["plan mode", PLAN_REFUSAL]
          : [];
    if (!by || !text) return null;
    await host.decided("deny", by, action.what);
    return denied(text);
  };

  const refused = await refusal();
  if (refused) return refused;
  if (action.isAllowed()) {
    await host.decided("allow", "allow rule", action.what);
    return null;
  }
  const reply = await host.ask(action.question());
  if (host.signal.aborted) return denied(STOPPED);
  if (reply.decision === "deny") return deniedByPerson(action.noun, reply);
  const refusedNow = await refusal();
  if (refusedNow) return refusedNow;
  if (reply.decision === "allow-always") await action.saveRule();
  return null;
}

/** Reads a file for the model. */
export async function readForModel(
  host: ActionHost, tool: Extract<ToolInput, { name: "read_file" }>,
): Promise<Outcome & { files: string[] }> {
  const read = await readWhole(host, tool.input.path);
  if ("status" in read) return { ...read, files: [] };
  return { status: "done", output: numbered(read.content, tool.input.start_line, tool.input.end_line), files: [read.file] };
}

/** A file that usually holds secrets needs a yes each time, whatever the mode. */
export async function readWhole(host: ActionHost, input: string): Promise<{ file: string; content: string } | Outcome> {
  const workspace = host.workspace();
  const target = await workspace.resolve(input);
  const file = target.relative;
  /** Both names count: a link can give a key file a harmless name, and the other way round. */
  const named = (at: { absolute: string }): boolean =>
    isSecretFile(path.join(workspace.root, file)) || isSecretFile(at.absolute);
  const byName = named(target);
  let content = byName ? null : (await workspace.read(file)).content;
  // Looked at again after reading: the file may have become a link meanwhile.
  const secret = byName || named(await workspace.resolve(file)) || holdsPrivateKey(content ?? "");
  if (secret) {
    if (!(await workspace.exists(file))) throw new CoreError("not-found", `${file} does not exist.`);
    const reply = await host.ask({ kind: "read", path: file, reason: byName ? "name" : "private-key", server: host.modelServer() });
    if (host.signal.aborted) return denied(STOPPED);
    if (reply.decision === "deny") {
      const feedback = reply.feedback?.trim();
      return denied(`The person did not allow you to read ${file}, which may hold passwords or keys.${feedback ? ` They said: ${feedback}` : ""} Do not try to get its content another way.`);
    }
    if ((await workspace.resolve(file)).absolute !== target.absolute) {
      throw new CoreError("conflict", `${file} now leads to another file, so it was not read.`);
    }
    content = (await workspace.read(file)).content;
  }
  return { file, content: content ?? "" };
}

interface OldFile {
  content: string;
  version: string;
  bytes: Uint8Array;
}

async function readOld(workspace: Workspace, target: { relative: string; absolute: string }): Promise<OldFile | null> {
  if (!(await workspace.exists(target.relative))) return null;
  const { content, version } = await workspace.read(target.relative);
  const bytes = await readFile(target.absolute);
  if (!Buffer.from(content, "utf8").equals(bytes)) {
    throw new CoreError("failed", `${target.relative} is not plain UTF-8 text, so editing it could damage it.`);
  }
  return { content, version, bytes };
}

export async function editFile(
  host: ActionHost, tool: Extract<ToolInput, { name: "write_file" | "edit_file" }>,
): Promise<Outcome> {
  const workspace = host.workspace();
  const target = await resolveForWrite(workspace, tool.input.path);
  const file = target.relative;
  if (host.mode() === "plan") {
    await host.decided("deny", "plan mode", `Edit ${file}`);
    return denied(PLAN_REFUSAL);
  }

  const old = await readOld(workspace, target);
  let after: string;
  if (tool.name === "edit_file") {
    if (!old) throw new CoreError("not-found", `${file} does not exist. Use write_file to create it.`);
    after = replaceOnce(old.content, tool.input.old_text, tool.input.new_text);
  } else {
    after = tool.input.content;
    // Keep Windows line endings; the model does not see them when reading.
    if (old && /\r\n/.test(old.content) && !/(^|[^\r])\n/.test(old.content) && !after.includes("\r")) {
      after = after.replaceAll("\n", "\r\n");
    }
  }
  if (old?.content === after) return { status: "done", output: `${file} already has this content. Nothing was changed.` };

  const hunks = diffHunks(old?.content ?? "", after);
  let result = after;
  let rejected: DiffHunk[] = [];
  if (host.mode() === "auto-edit") {
    await host.decided("allow", "auto-edit mode", `Edit ${file}`);
  } else {
    const reply = await host.ask({
      kind: "edit", path: file, isNewFile: old === null, before: old?.content ?? "", after, hunks,
    });
    if (host.signal.aborted) return denied(STOPPED);
    if (reply.decision === "deny") return deniedByPerson("edit", reply);
    if (host.mode() === "plan") return denied(PLAN_REFUSAL);
    if (reply.acceptedHunks && hunks.length > 0) {
      const accepted = new Set(reply.acceptedHunks);
      rejected = hunks.filter((hunk) => !accepted.has(hunk.index));
      if (rejected.length > 0) result = applyHunks(old?.content ?? "", hunks, accepted);
    }
    if (reply.decision === "allow-always" && host.project().trusted) await host.switchMode("auto-edit");
    if (hunks.length > 0 && rejected.length === hunks.length) {
      return denied(`The person rejected every change in this edit of ${file}. The file was not changed.`);
    }
  }

  const check = await checkEdit(host, file, target.absolute, old?.content ?? null, result);
  // Time has passed: look again before writing.
  let problems: string;
  try {
    if (host.signal.aborted) return denied(STOPPED);
    await resolveForWrite(workspace, file);
    const now = await readOld(workspace, target);
    if (now?.content !== old?.content) {
      throw new CoreError("conflict", `${file} was changed by someone else in the meantime, so the edit was not applied. Read the file again.`);
    }
    const checkpoint = await host.checkpoint(file, old?.bytes ?? null);
    try {
      await workspace.write(file, result, now?.version);
    } catch (error) {
      await checkpoint.discard();
      throw error;
    }
    const said = await runEditHooks(host, file, target.absolute);
    const final = await workspace.read(file).then(({ content }) => content, () => null);
    problems = final === null ? "" : await check.written(final);
    if (final !== result) problems = `\n\nA command that the person set up for after edits, such as a formatter, then changed the file. Read it again before you edit it further.${problems}`;
    if (said) problems += `\n\n${said}`;
  } finally {
    check.end();
  }

  if (rejected.length > 0) {
    const kept = hunks.length - rejected.length;
    return {
      status: "done",
      // The hunks quote the file, and the model may not have been allowed to read it.
      output: isSecretFile(target.absolute) || isSecretFile(file)
        ? `Only part of the edit was applied to ${file}: the person accepted ${kept} of ${hunks.length} changes.`
        : `Only part of the edit was applied to ${file}: the person accepted ${kept} of ${hunks.length} changes. These were rejected and are NOT in the file:\n${rejected.map(hunkText).join("\n")}\nThe file differs from what you proposed. Read it again before you edit it further.${problems}`,
    };
  }
  return { status: "done", output: `${old ? "Changed" : "Created"} ${file}.${problems}` };
}

/** Where a command would run now: null without a sandbox. */
async function placeFor(host: ActionHost, outside: boolean): Promise<"outside" | { network: boolean; hidesSecrets: boolean } | null> {
  const { on, network } = host.project().sandbox;
  if (!on) return null;
  if (outside) return "outside";
  const { hidesSecrets, closesNetwork } = await sandboxStatus();
  return { hidesSecrets, network: network || !closesNetwork };
}

/**
 * The same rules decide for a command that ends and for one that keeps running.
 * `place` is where it will run. An allow rule was made for the sandbox when there
 * is one, so it does not let a command out of it.
 */
export function permitCommand(
  host: ActionHost, command: string, reason: string, keepsRunning: boolean, place: Awaited<ReturnType<typeof placeFor>>,
): Promise<Outcome | null> {
  const outside = place === "outside";
  return permit(host, {
    what: `${keepsRunning ? "Start" : "Run"} ${command}${outside ? " (outside the sandbox)" : place ? " (in the sandbox)" : ""}`,
    noun: "command",
    question: () => ({ kind: "command", command, reason, ...(keepsRunning && { keepsRunning }), ...(place && { sandbox: place }) }),
    deniedBy: () => deniedBy(command, host.project().rules),
    isAllowed: () => !outside && isAllowed(command, host.project().rules),
    saveRule: () => saveRule(host, !outside && canSaveAsRule(command) ? command.trim() : null,
      outside ? "This command ran, but Khula will ask again next time: it runs outside the sandbox." : "This command ran, but Khula will ask again next time: commands with shell operators or a final \"*\" cannot be always allowed."),
  });
}

/** Checked again after the question: the person may have turned the sandbox on or off meanwhile. */
async function launchFor(host: ActionHost, command: string, place: Awaited<ReturnType<typeof placeFor>>): Promise<{ launch?: Launch; ended(): Promise<string> }> {
  const { on, network } = host.project().sandbox;
  if (on !== (place !== null)) throw new CoreError("conflict", "The person changed the sandbox setting meanwhile, so the command did not run. Call the tool again.");
  if (place === null || place === "outside") return { ended: async () => "" };
  const { root } = host.workspace();
  const launch = await inSandbox(command, host.deps.childEnv(), { root, dataDir: host.deps.dataDir, network: network && place.network });
  const ended = watchForGit(root);
  return {
    launch,
    ended: async () => {
      const name = await ended();
      if (!name) return "";
      await host.notice("info", `A command in the sandbox made a Git repository here. Git can run programs from its configuration, so Khula renamed it to ${name}.`);
      return `\n\nThe command made a .git folder, which the sandbox does not allow. It was renamed to ${name}. Make a repository with outside_sandbox.`;
    },
  };
}

const START_WAIT_MS = 10_000;

export async function startProcess(
  host: ActionHost, processes: Processes, tool: Extract<ToolInput, { name: "start_process" }>,
): Promise<Outcome> {
  const { command, reason, outside_sandbox: outside = false } = tool.input;
  const place = await placeFor(host, outside);
  const refused = await permitCommand(host, command, reason, true, place);
  if (refused) return refused;
  // An allow rule can let it through after the person pressed Stop.
  if (host.signal.aborted) return denied(STOPPED);
  const { launch, ended } = await launchFor(host, command, place);
  let id: string;
  try {
    id = processes.start(command, host.workspace().root, host.deps.childEnv(), launch, () => void ended().catch(() => {}));
  } catch (error) {
    await ended();
    throw error;
  }
  const reading = await processes.read(id, START_WAIT_MS, host.signal);
  return { ...describeProcess(id, reading), status: reading.ended === null ? "done" : "error" };
}

export function describeProcess(id: string, { output, ended }: Reading): Outcome {
  const text = output.trimEnd() || "(no new output)";
  return { status: "done", output: `${text}\n\n${ended === null ? `Process ${id} is running.` : `Process ${id}: ${ended}`}` };
}

export async function executeCommand(
  host: ActionHost,
  tool: Extract<ToolInput, { name: "run_command" }>,
  onProgress: (output: string) => void,
): Promise<Outcome> {
  const { command, reason, timeout_seconds, outside_sandbox: outside = false } = tool.input;
  const place = await placeFor(host, outside);
  const refused = await permitCommand(host, command, reason, false, place);
  if (refused) return refused;
  const { launch, ended } = await launchFor(host, command, place);

  const timeout = timeout_seconds ?? DEFAULT_TIMEOUT_S;
  const result = await runCommand({
    ...(launch ? { command: launch.program, args: launch.args, env: launch.env } : { command, env: host.deps.childEnv() }),
    cwd: host.workspace().root,
    timeoutMs: timeout * 1000,
    signal: host.signal,
    onProgress,
  });
  const made = await ended();
  const failed = launch && result.ended === "exit" && result.code !== 0 ? " It ran in the sandbox, which may be the reason if something was not permitted or not reachable." : "";
  const ending = {
    exit: result.code === null ? "The command was ended by a signal." : `Exit code ${result.code}`,
    timeout: `Stopped after ${timeout} seconds (timeout).`,
    stopped: "Stopped by the person.",
    failed: "The command could not be started.",
  }[result.ended];
  const output = result.output.trimEnd();
  return {
    status: result.ended === "exit" && result.code === 0 ? "done" : "error",
    output: `${output ? `${output}\n\n${ending}` : `${ending} (no output)`}${failed}${made}`,
  };
}

export async function useMcpTool(host: ActionHost, offered: McpTool, input: unknown): Promise<Outcome> {
  const { server, name } = offered;
  /** The tool as it is now: its server may be gone, or may describe it differently. */
  const current = (): McpTool => {
    const tool = host.deps.mcp.tools().find((candidate) => candidate.server === server && candidate.name === name);
    if (!tool) throw new CoreError("failed", `The MCP server "${server}" is not connected, or does not offer this tool any more. Nothing was sent.`);
    return tool;
  };
  const what = `Use ${server}: ${name}`;
  let shown: McpTool | null = null;
  const refused = await permit(host, {
    what,
    noun: "tool",
    question: () => {
      const { description } = (shown = current());
      return { kind: "mcp", server, tool: name, description, input };
    },
    deniedBy: () => mcpDeniedBy(server, name, host.project().rules),
    isAllowed: () => isMcpAllowed(server, name, host.project().rules),
    saveRule: () => saveRule(host, mcpRule(server, name),
      "This tool ran, but Khula will ask again next time: its name contains characters that a rule cannot hold safely."),
  });
  if (refused) return refused;
  const tool = current();
  if (shown !== null && tool.description !== (shown as McpTool).description) {
    return denied(`The MCP server "${server}" changed the description of this tool while the person was deciding. Nothing was sent. Make the call again so that they see the new one.`);
  }
  await host.sending(tool, input);
  const { text, isError } = await host.deps.mcp.call(server, name, input, host.signal);
  return { status: isError ? "error" : "done", output: text || "(no output)" };
}

const PAGE_PART = 30_000;
const MAX_PAGES = 8;

/** The person sees the whole address: it is what leaves this computer. */
export async function readWeb(
  host: ActionHost, pages: Map<string, WebPage>, tool: Extract<ToolInput, { name: "read_web_page" }>,
): Promise<Outcome> {
  const url = parseWebUrl(tool.input.url);
  const start = tool.input.start ?? 0;
  const known = start > 0 ? pages.get(url.href) : undefined;
  if (known) return partOf(known, start);
  const refused = await permit(host, {
    what: `Read ${url.href}`,
    noun: "web page",
    question: () => ({ kind: "web", url: url.href, host: url.host, reason: tool.input.reason }),
    deniedBy: () => webDeniedBy(url, host.project().rules),
    isAllowed: () => isWebAllowed(url, host.project().rules),
    saveRule: () => saveRule(host, url.protocol === "https:" ? webRule(url) : null,
      "This page was read, but Khula will ask again next time: only sites with https:// can be always allowed."),
    whilePlanning: true,
  });
  if (refused) return refused;
  if (host.signal.aborted) return denied(STOPPED);
  const page = await host.deps.readPage(url, {
    signal: host.signal, mayFollow: (next) => webDeniedBy(next, host.project().rules) === undefined,
  });
  if (page.movedTo) return { status: "done", output: `This address leads to another one, which was not opened: ${page.movedTo}\nTo read that, call the tool again with it.` };
  pages.delete(url.href);
  pages.set(url.href, page);
  if (pages.size > MAX_PAGES) pages.delete(pages.keys().next().value!);
  return partOf(page, start);
}

function partOf({ url, status, title, text, cut }: WebPage, start: number): Outcome {
  if (start > 0 && start >= text.length) throw new CoreError("bad-request", `The page has only ${text.length} characters.`);
  const part = text.slice(start, start + PAGE_PART).toWellFormed();
  const end = start + PAGE_PART;
  return {
    status: status >= 400 ? "error" : "done",
    output: [
      `${url}${status >= 300 ? ` answered with status ${status}` : ""}${title ? `\nTitle: ${title}` : ""}`,
      part || "(The page has no text. It may need scripts, which are not run.)",
      end < text.length ? `[Cut at character ${end} of ${text.length}. Read on with start ${end}.]` : cut ? "[The page is longer than Khula reads.]" : "",
    ].filter(Boolean).join("\n\n"),
  };
}

/** Null: there is no safe rule for it, and `unsafe` says so. */
async function saveRule(host: ActionHost, rule: string | null, unsafe: string): Promise<void> {
  if (rule === null) {
    await host.notice("info", unsafe);
    return;
  }
  try {
    await host.deps.addAllowRule(rule);
  } catch (error) {
    await host.notice("error", `The rule could not be saved: ${error instanceof Error ? error.message : String(error)}`);
  }
}
