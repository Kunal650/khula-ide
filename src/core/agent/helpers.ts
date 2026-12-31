/** Helpers: short conversations of their own that only read, and end with a report to the agent. */
import { CoreError } from "../../shared/protocol.ts";
import { ProviderError, type Message, type ModelResponse, type ToolCall, type ToolResult, type ToolSpec } from "../providers/types.ts";
import { note } from "./prompt.ts";
import { parseTool, type ToolInput, toolSpecs } from "./tools.ts";

/** Nothing here changes a file, runs a program, reaches the internet or asks the person. */
const HELPER_TOOLS = ["read_file", "list_dir", "search_text", "find_files", "check_file"] as const;
export type HelperTool = Extract<ToolInput, { name: (typeof HELPER_TOOLS)[number] }>;
const isHelperTool = (tool: ToolInput): tool is HelperTool => (HELPER_TOOLS as readonly string[]).includes(tool.name);

export const helperToolSpecs = (): ToolSpec[] => toolSpecs(false).filter(({ name }) => (HELPER_TOOLS as readonly string[]).includes(name));

const MAX_REQUESTS = 30;
const MAX_RETRIES = 2;
const MAX_REPORT = 20_000;
const REPORT_NOW = note("Stop here and call no more tools. Write your report now from what you have found, and say what you did not get to.");
const EMPTY = note("Your answer was empty. Write your report.");

/** What a helper needs from the session that it works for. */
export interface HelperHost {
  readonly signal: AbortSignal;
  /** One request to the model, which the session logs and counts. */
  request(messages: Message[]): Promise<ModelResponse>;
  /** Whether the last request was about as long as the model can take. */
  isFull(): boolean;
  /** Why it may not go on, such as the spending limit. */
  mustStop(): string | null;
  read(tool: HelperTool): Promise<{ output: string; isError: boolean }>;
  /** Tells the person and the log about a tool call, before it runs. */
  onStep(call: ToolCall): Promise<void>;
}

export interface Report {
  ok: boolean;
  text: string;
}

export async function runHelper(host: HelperHost, task: string): Promise<Report> {
  const messages: Message[] = [{ role: "user", parts: [{ type: "text", text: task }] }];
  let latest = "";
  let retries = 0;
  let nudged = false;
  let closing = false;
  const failed = (why: string): Report => ({ ok: false, text: cap(latest ? `${why} Its last words before that:\n${latest}` : why) });

  for (let n = 1; n <= MAX_REQUESTS; n++) {
    host.signal.throwIfAborted();
    const stop = host.mustStop();
    if (stop) return failed(stop);
    const lastMessage = messages.at(-1);
    if (!closing && (n === MAX_REQUESTS || host.isFull()) && lastMessage?.role === "user") {
      closing = true;
      lastMessage.parts.push({ type: "text", text: REPORT_NOW });
    }
    let response: ModelResponse;
    try {
      response = await host.request(messages);
      retries = 0;
    } catch (error) {
      host.signal.throwIfAborted();
      if (!(error instanceof ProviderError)) throw error;
      if (error.kind === "retry" && retries++ < MAX_RETRIES) continue;
      return failed(`The model could not go on: ${error.message}`);
    }
    const { text, toolCalls, raw, stopReason } = response;
    if (stopReason === "refusal") return { ok: false, text: "The model declined this task." };
    if (text) latest = text;
    if (text || toolCalls.length > 0) messages.push({ role: "assistant", text, toolCalls, ...(raw !== undefined && { raw }) });
    if (stopReason === "pause") continue;
    if (toolCalls.length === 0) {
      if (text) return { ok: true, text: cap(stopReason === "max-tokens" ? `${text}\n[The report reached the length limit of the model.]` : text) };
      if (nudged) return failed("The model gave no report.");
      nudged = true;
      if (lastMessage?.role === "user") lastMessage.parts.push({ type: "text", text: EMPTY });
      continue;
    }
    if (closing) return failed("It did not finish in the number of steps it has.");
    const parts: ToolResult[] = [];
    for (const call of toolCalls) {
      host.signal.throwIfAborted();
      const { output, isError } = await runCall(host, call, stopReason !== "tool-use");
      parts.push({ type: "tool-result", callId: call.id, output, isError });
    }
    messages.push({ role: "user", parts });
  }
  return failed("It did not finish in the number of steps it has.");
}

async function runCall(host: HelperHost, call: ToolCall, cut: boolean): Promise<{ output: string; isError: boolean }> {
  if (cut) return { output: "Not run: your answer reached the length limit, so this call may be incomplete.", isError: true };
  if (call.invalid !== undefined) return { output: "Not run: the input is not valid JSON.", isError: true };
  try {
    const known = (HELPER_TOOLS as readonly string[]).includes(call.name);
    const tool = known ? parseTool(call.name, call.input) : null;
    if (!tool || !isHelperTool(tool)) {
      throw new CoreError("bad-request", `A helper has no tool "${call.name.slice(0, 80)}". It can only read: ${HELPER_TOOLS.join(", ")}.`);
    }
    await host.onStep(call);
    return await host.read(tool);
  } catch (error) {
    host.signal.throwIfAborted();
    return { output: error instanceof Error ? error.message : String(error), isError: true };
  }
}

const cap = (text: string): string => (text.length <= MAX_REPORT ? text : `${text.slice(0, MAX_REPORT).toWellFormed()}\n[The rest of the report was cut.]`);
