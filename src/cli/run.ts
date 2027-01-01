/** One task, from the message to the end of the agent's turn, shown and answered in a terminal. */
import type { Events, PermissionReply, PermissionRequest, TranscriptItem } from "../shared/protocol.ts";
import type { RunArgs } from "./args.ts";
import { questionFor, replyFrom } from "./ask.ts";
import type { Api } from "./rpc.ts";
import { oneLine, shown } from "./text.ts";

export interface Screen {
  /** What the agent says. */
  say(text: string): void;
  /** Everything else, one line at a time. */
  tell(line: string, look?: "dim" | "bold" | "warn" | "add" | "remove"): void;
  /** Null: there is nobody to ask. The signal takes the question back, which counts as no answer. */
  ask: ((prompt: string, signal: AbortSignal) => Promise<string>) | null;
}

export const FINISHED = 0;
export const FAILED = 1;
export const UNANSWERED = 3;

const NOBODY: PermissionReply = {
  decision: "deny",
  feedback: "Nobody can answer: Khula was started without a terminal, so only what the person's rules allow can run. Do what you can without this, and say at the end what was left out.",
};
const OUTPUT_LINES = 12;

export async function runTask(api: Api, args: RunArgs, screen: Screen, stop: AbortSignal): Promise<number> {
  let project = await api.call("project.open", { root: args.folder });
  if (!project.trusted && screen.ask) {
    screen.tell(`Khula does not know this folder yet: ${shown(project.root)}`, "bold");
    if (project.tooWide) screen.tell("It holds far more than one project. Trust in it would cover all of that.", "warn");
    screen.tell("If you trust it, the agent follows its instruction files, and can run commands that you approve.");
    screen.tell("Without trust it can still read, and propose edits.");
    const answer = await screen.ask("Trust this folder? y = yes, n = no", stop).catch(() => "");
    if (replyFrom(answer, { always: false }).decision === "allow") project = await api.call("project.trust", { trusted: true });
  }
  if (stop.aborted) return FAILED;
  if (!project.trusted) screen.tell("This folder is not trusted: no commands, no MCP tools, no project instructions.", "dim");
  const { model } = await api.call("settings.get");
  const latest = args.resume ? (await api.call("session.list", {}))[0] : undefined;
  if (args.resume && !latest) screen.tell("There is no earlier session in this folder. This is a new one.", "dim");
  const session = latest ? await api.call("session.open", { id: latest.id }) : await api.call("session.create", args.agent ? { agent: args.agent } : {});
  const { id } = session;
  if (session.running) throw new Error("The agent is still working in that session.");
  await api.call("session.setMode", { id, mode: args.mode });
  screen.tell(`${shown(project.name)}, ${shown(session.agent ?? model.model)}, mode ${args.mode}${latest ? `, going on with ${oneLine(latest.title, 60)}` : ""}`, "dim");

  const done = Promise.withResolvers<void>();
  const answered = new Set<string>();
  const show = new Transcript(screen, new Set(session.transcript.map((item) => item.id)));
  let unanswered = false;
  let status: Events["session.status"] | null = null;
  let sent = false;
  let asking = Promise.resolve();
  let open = new AbortController();

  const answer = async (request: PermissionRequest): Promise<void> => {
    const question = questionFor(request);
    show.endLine();
    for (const [i, line] of question.lines.entries()) {
      screen.tell(line, i === 0 ? "bold" : /^Careful:/.test(line) ? "warn" : request.kind !== "edit" && request.kind !== "agent" ? undefined : line.startsWith("  + ") ? "add" : line.startsWith("  - ") ? "remove" : undefined);
    }
    let reply = NOBODY;
    if (screen.ask) {
      const signal = AbortSignal.any([stop, open.signal]);
      const line = await screen.ask(question.prompt, signal).catch(() => null);
      if (line === null) return; // Taken back: the turn was stopped.
      reply = replyFrom(line, question);
    } else {
      unanswered = true;
      screen.tell("Denied, because nobody can answer here.", "warn");
    }
    // It may have been settled another way while the person was thinking.
    await api.call("session.reply", { id, requestId: request.id, reply }).catch((error: Error) => screen.tell(shown(error.message), "warn"));
  };

  api.on((event, data) => {
    if (event === "session.delta") {
      const { sessionId, itemId, text } = data as Events["session.delta"];
      if (sessionId === id) show.delta(itemId, text);
    } else if (event === "session.item") {
      const { sessionId, item } = data as Events["session.item"];
      if (sessionId === id) show.item(item);
    } else if (event === "session.status") {
      const next = data as Events["session.status"];
      if (next.sessionId !== id) return;
      status = next;
      if (next.pending.length === 0) { open.abort(); open = new AbortController(); }
      for (const request of next.pending) {
        if (answered.has(request.id)) continue;
        answered.add(request.id);
        asking = asking.then(() => answer(request));
      }
      if (sent && !next.running) done.resolve();
    }
  });
  const onStop = (): void => {
    screen.tell("Stopping.", "warn");
    void api.call("session.stop", { id }).catch(() => {}).finally(() => done.resolve());
  };
  stop.addEventListener("abort", onStop, { once: true });
  await api.call("session.send", { id, text: args.task });
  sent = true;
  const now = status as Events["session.status"] | null;
  if (now && !now.running) done.resolve();
  await Promise.race([done.promise, api.closed]);
  stop.removeEventListener("abort", onStop);
  show.endLine();

  const end = status as Events["session.status"] | null;
  if (!end || (end.running && !stop.aborted)) throw new Error("Khula's core ended before the agent was done.");
  if (end.processes.length > 0) screen.tell(`Ending what the agent started: ${end.processes.map(({ command }) => oneLine(command, 60)).join("; ")}`, "dim");
  if (end.changedFiles.length > 0) {
    screen.tell(`Changed: ${end.changedFiles.map(({ path }) => shown(path)).join(", ")}. To undo it, open this session in Khula's window.`, "dim");
  }
  const cost = end.usage.estimatedCostUsd;
  if (end.agent) screen.tell(cost === null ? `${shown(end.agent)} does not say what this cost` : `About $${cost.toFixed(4)}, as ${shown(end.agent)} says`, "dim");
  else screen.tell(`${end.usage.inputTokens + end.usage.cacheReadTokens + end.usage.cacheWriteTokens} tokens in, ${end.usage.outputTokens} out${cost === null ? ", cost unknown" : cost > 0 ? `, about $${cost.toFixed(4)}` : ""}`, "dim");
  return stop.aborted || show.failed ? FAILED : unanswered ? UNANSWERED : FINISHED;
}

/** Prints each thing once, although items arrive again whenever they change. */
class Transcript {
  readonly #screen: Screen;
  readonly #seen: Set<string>;
  readonly #ended = new Set<string>();
  readonly #steps = new Set<string>();
  #streaming: { id: string; text: string } | null = null;
  /** Whether the last thing that happened was an error. */
  failed = false;

  constructor(screen: Screen, seen: Set<string>) {
    this.#screen = screen;
    this.#seen = seen;
  }

  endLine(): void {
    if (this.#streaming?.text && !this.#streaming.text.endsWith("\n")) this.#screen.say("\n");
    this.#streaming = null;
  }

  delta(id: string, text: string): void {
    if (this.#streaming?.id !== id) {
      this.endLine();
      this.#streaming = { id, text: "" };
    }
    this.#seen.add(id);
    this.#streaming.text += text;
    this.#screen.say(shown(text));
  }

  item(item: TranscriptItem): void {
    const isNew = !this.#seen.has(item.id);
    this.#seen.add(item.id);
    switch (item.type) {
      case "user": return;
      case "assistant":
        this.failed = false;
        // Emptied because the request is made again: what was printed stays, and the new answer follows.
        if (!item.text) this.endLine();
        else if (isNew) { this.endLine(); this.#screen.say(`${shown(item.text)}\n`); }
        return;
      case "notice":
        if (!isNew) return;
        this.endLine();
        this.failed = item.level === "error";
        this.#screen.tell(shown(item.text), item.level === "error" ? "warn" : "dim");
        return;
      case "tool": return this.#tool(item, isNew);
    }
  }

  #tool(item: Extract<TranscriptItem, { type: "tool" }>, isNew: boolean): void {
    if (isNew) {
      this.endLine();
      this.#screen.tell(`> ${oneLine(item.title)}`, "dim");
    }
    if (item.status === "running") {
      if (item.name !== "ask_helpers") return;
      for (const step of item.output.split("\n")) {
        const key = `${item.id} ${step}`;
        if (!step || this.#steps.has(key)) continue;
        this.#steps.add(key);
        this.#screen.tell(`    ${oneLine(step)}`, "dim");
      }
      return;
    }
    if (this.#ended.has(item.id)) return;
    this.#ended.add(item.id);
    const lines = item.output.trim().split("\n");
    if (item.name === "run_command" || item.name === "start_process") {
      if (lines.length > OUTPUT_LINES) this.#screen.tell(`    [${lines.length - OUTPUT_LINES} lines before this]`, "dim");
      for (const line of lines.slice(-OUTPUT_LINES)) this.#screen.tell(`    ${shown(line)}`, "dim");
    } else if (item.status !== "done") {
      this.#screen.tell(`    ${item.status === "denied" ? "Denied" : "Failed"}: ${oneLine(lines[0] ?? "")}`, "dim");
    }
  }
}
