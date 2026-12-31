/** The two tools that change something: editing a file and running a command. */
import { readFile } from "node:fs/promises";
import type { AgentDeps, Workspace } from "../interfaces.ts";
import {
  CoreError,
  type AgentMode, type DiffHunk, type PermissionReply, type PermissionRequest, type ProjectInfo,
} from "../../shared/protocol.ts";
import { DEFAULT_TIMEOUT_S, runCommand } from "./command.ts";
import { applyHunks, diffHunks, hunkText, replaceOnce, resolveForWrite } from "./edits.ts";
import { canSaveAsRule, deniedBy, isAllowed } from "./rules.ts";
import type { ToolInput } from "./tools.ts";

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
  /** Records a decision that was made without asking. */
  decided(decision: "allow" | "deny", by: string, what: string): Promise<void>;
  notice(level: "info" | "error", text: string): Promise<void>;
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

  // Time has passed: look again before writing.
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

  if (rejected.length > 0) {
    const kept = hunks.length - rejected.length;
    return {
      status: "done",
      output: `Only part of the edit was applied to ${file}: the person accepted ${kept} of ${hunks.length} changes. These were rejected and are NOT in the file:\n${rejected.map(hunkText).join("\n")}\nThe file differs from what you proposed. Read it again before you edit it further.`,
    };
  }
  return { status: "done", output: old ? `Changed ${file}.` : `Created ${file}.` };
}

export async function executeCommand(
  host: ActionHost,
  tool: Extract<ToolInput, { name: "run_command" }>,
  onProgress: (output: string) => void,
): Promise<Outcome> {
  const { command, reason, timeout_seconds } = tool.input;

  /** Checked before asking, and again after: rules can change in between. */
  const refusal = async (): Promise<Outcome | null> => {
    const project = host.project();
    const rule = deniedBy(command, project.rules);
    const [by, text] = rule !== undefined
      ? [`deny rule "${rule}"`, `Refused: the person's rules deny this command (rule: ${rule}). Do not try to get around the rule.`]
      : !project.trusted
        ? ["untrusted project", "Refused: commands cannot run because the person has not marked this project as trusted."]
        : host.mode() === "plan"
          ? ["plan mode", PLAN_REFUSAL]
          : [];
    if (!by || !text) return null;
    await host.decided("deny", by, `Run ${command}`);
    return denied(text);
  };

  const refused = await refusal();
  if (refused) return refused;
  if (isAllowed(command, host.project().rules)) {
    await host.decided("allow", "allow rule", `Run ${command}`);
  } else {
    const reply = await host.ask({ kind: "command", command, reason });
    if (host.signal.aborted) return denied(STOPPED);
    if (reply.decision === "deny") return deniedByPerson("command", reply);
    const refusedNow = await refusal();
    if (refusedNow) return refusedNow;
    if (reply.decision === "allow-always") await saveRule(host, command);
  }

  const timeout = timeout_seconds ?? DEFAULT_TIMEOUT_S;
  const result = await runCommand({
    command,
    cwd: host.workspace().root,
    env: host.deps.childEnv(),
    timeoutMs: timeout * 1000,
    signal: host.signal,
    onProgress,
  });
  const ending = {
    exit: result.code === null ? "The command was ended by a signal." : `Exit code ${result.code}`,
    timeout: `Stopped after ${timeout} seconds (timeout).`,
    stopped: "Stopped by the person.",
    failed: "The command could not be started.",
  }[result.ended];
  const output = result.output.trimEnd();
  return {
    status: result.ended === "exit" && result.code === 0 ? "done" : "error",
    output: output ? `${output}\n\n${ending}` : `${ending} (no output)`,
  };
}

async function saveRule(host: ActionHost, command: string): Promise<void> {
  if (!canSaveAsRule(command)) {
    await host.notice("info", "This command ran, but Khula will ask again next time: commands with shell operators or a final \"*\" cannot be always allowed.");
    return;
  }
  try {
    await host.deps.addAllowRule(command.trim());
  } catch (error) {
    await host.notice("error", `The rule could not be saved: ${error instanceof Error ? error.message : String(error)}`);
  }
}
