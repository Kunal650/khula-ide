import { randomUUID } from "node:crypto";
import OpenAI from "openai";
import { fromStatus, isOverflowText, publicUrl, redact } from "./errors.ts";
import { hostedCostUsd } from "./prices.ts";
import { MAX_SDK_RETRIES, reportingFetch } from "./retries.ts";
import {
  LIST_TIMEOUT_MS, MAX_LISTED, ProviderError,
  type ListingProvider, type Message, type ModelProvider, type ModelRequest, type ModelResponse, type StopReason, type ToolCall,
} from "./types.ts";

type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;

const NEVER = new AbortController().signal;
const DEFAULT_URL = "https://api.openai.com/v1";
/** A local model may think for a long time before its first token. */
const TIMEOUT_MS = 30 * 60_000;

/** Any server that speaks the chat completions protocol, local ones included. */
export function createOpenAiProvider(opts: {
  model: string;
  key: string | undefined;
  baseUrl?: string;
}): ListingProvider {
  const { model, key } = opts;
  const baseURL = opts.baseUrl?.trim() || DEFAULT_URL;
  if (!key && baseURL === DEFAULT_URL) {
    throw new ProviderError(
      "missing-key",
      "No API key is set for the OpenAI-compatible provider. Add one in Settings, or set the address of a local server such as Ollama.",
    );
  }
  if (!URL.canParse(baseURL)) {
    throw new ProviderError("bad-request", "The address of the model server in Settings is not a valid URL.");
  }
  const endpoint = publicUrl(baseURL);
  const retries = reportingFetch();
  const client = new OpenAI({
    fetch: retries.fetch,
    maxRetries: MAX_SDK_RETRIES,
    // Local servers ignore the key, but the SDK insists on one.
    apiKey: key || "no-key",
    adminAPIKey: null,
    organization: null,
    project: null,
    baseURL,
    timeout: TIMEOUT_MS,
    logLevel: "off",
  });
  return {
    endpoint,
    async stream(request) {
      const progress = { started: false };
      retries.listen(request.onRetry);
      try {
        return await run(client, model, request, progress);
      } catch (error) {
        throw toProviderError(error, key, endpoint, request.signal, progress.started);
      }
    },
    async models() {
      const ids: string[] = [];
      try {
        for await (const { id } of client.models.list({ timeout: LIST_TIMEOUT_MS, maxRetries: 0 })) {
          if (typeof id === "string") ids.push(id.replace(/^models\//, ""));
          if (ids.length >= MAX_LISTED) break;
        }
      } catch (error) {
        throw toProviderError(error, key, endpoint, NEVER, false);
      }
      return ids;
    },
  };
}

interface PartialCall {
  id: string;
  name: string;
  args: string;
  /** What the server attached to the call, such as Gemini's thought signature. */
  extra?: unknown;
}

/**
 * Kept beside a message as `raw`. Gemini refuses the next request of a turn
 * when a call comes back without the signature it was sent with.
 */
interface Raw {
  extraContent: Record<string, unknown>;
}

async function run(
  client: OpenAI, model: string, request: ModelRequest, progress: { started: boolean },
): Promise<ModelResponse> {
  const stream = await client.chat.completions.create(
    {
      model,
      messages: toMessages(request.system, request.messages),
      stream: true,
      stream_options: { include_usage: true },
      ...(request.tools.length > 0
        ? {
            tools: request.tools.map((tool) => ({
              type: "function" as const,
              function: { name: tool.name, description: tool.description, parameters: tool.schema },
            })),
          }
        : {}),
    },
    { signal: request.signal },
  );
  progress.started = true;

  let text = "";
  let finish: string | null = null;
  let servedBy: string | undefined;
  let usage: ModelResponse["usage"] = null;
  const calls: PartialCall[] = [];
  /** Position in `calls` of the call each stream index is filling. */
  const byIndex = new Map<number, number>();

  for await (const chunk of stream) {
    if (chunk.model) servedBy = chunk.model;
    if (chunk.usage) {
      const { prompt_tokens: prompt = 0, completion_tokens: answer = 0, total_tokens: all = 0, prompt_tokens_details: details } = chunk.usage;
      const cached = details?.cached_tokens ?? 0;
      const written = details?.cache_write_tokens ?? 0;
      usage = {
        inputTokens: Math.max(0, prompt - cached - written),
        // Gemini leaves its thinking out of the answer's tokens, but bills it. The total has it.
        outputTokens: Math.max(answer, all - prompt),
        cacheReadTokens: cached,
        cacheWriteTokens: written,
      };
    }
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason) finish = choice.finish_reason;
    const delta = choice.delta;
    if (delta?.content) {
      text += delta.content;
      request.onText(delta.content);
    }
    for (const part of delta?.tool_calls ?? []) {
      const index = part.index ?? calls.length;
      const current = calls[byIndex.get(index) ?? -1];
      // Some servers give every call index 0; a new id with a name is a new call.
      const isNew = !current || (part.id && part.function?.name && current.id && part.id !== current.id);
      const call = isNew ? { id: "", name: "", args: "" } : current;
      if (isNew) byIndex.set(index, calls.push(call) - 1);
      if (part.id) call.id = part.id;
      if (part.function?.name) call.name = part.function.name;
      const extra = (part as { extra_content?: unknown }).extra_content;
      if (extra) call.extra = extra;
      const args: unknown = part.function?.arguments;
      if (typeof args === "string") call.args += args;
      else if (args) call.args = JSON.stringify(args);
    }
  }
  if (finish === null && calls.length > 0) {
    throw new ProviderError("retry", "The answer was cut off in the middle of a tool call.");
  }

  const toolCalls = finishCalls(calls);
  const extras = toolCalls.flatMap((call, i) => (calls[i]!.extra ? [[call.id, calls[i]!.extra] as const] : []));
  return {
    text,
    toolCalls,
    stopReason: stopReason(finish, toolCalls.length > 0),
    ...(finish ? { stopDetail: finish } : {}),
    usage,
    costUsd: usage && hostedCostUsd(new URL(client.baseURL).hostname, model, usage),
    ...(extras.length > 0 ? { raw: { extraContent: Object.fromEntries(extras) } satisfies Raw } : {}),
    ...(servedBy && servedBy !== model ? { servedBy } : {}),
  };
}

function stopReason(finish: string | null, hasCalls: boolean): StopReason {
  if (finish === "length") return "max-tokens";
  if (finish === "content_filter") return "refusal";
  // Several local servers say "stop" even when they ask for tools.
  return hasCalls ? "tool-use" : "end";
}

function finishCalls(calls: PartialCall[]): ToolCall[] {
  const seen = new Set<string>();
  return calls.map((call) => {
    // Ids go back to this server and perhaps later to another vendor, which
    // accept only these characters.
    let id = call.id.replace(/[^A-Za-z0-9_-]/g, "_");
    if (!id || seen.has(id)) id = `call_${randomUUID().replaceAll("-", "")}`;
    seen.add(id);
    if (!call.args.trim()) return { id, name: call.name, input: {} };
    try {
      return { id, name: call.name, input: JSON.parse(call.args) as unknown };
    } catch {
      return { id, name: call.name, input: {}, invalid: call.args };
    }
  });
}

function toMessages(system: string, messages: Message[]): ChatMessage[] {
  const out: ChatMessage[] = [{ role: "system", content: system }];
  for (const message of messages) {
    if (message.role === "assistant") {
      if (!message.text && message.toolCalls.length === 0) continue;
      const extras = (message.raw as Partial<Raw> | undefined)?.extraContent ?? {};
      out.push({
        role: "assistant",
        content: message.text || null,
        ...(message.toolCalls.length > 0
          ? {
              tool_calls: message.toolCalls.map((call) => ({
                id: call.id,
                type: "function" as const,
                function: { name: call.name, arguments: JSON.stringify(call.input ?? {}) },
                ...(Object.hasOwn(extras, call.id) ? { extra_content: extras[call.id] } : {}),
              })),
            }
          : {}),
      });
      continue;
    }
    const texts: string[] = [];
    const images: OpenAI.Chat.Completions.ChatCompletionContentPartImage[] = [];
    for (const part of message.parts) {
      if (part.type === "text") texts.push(part.text);
      else if (part.type === "image") {
        if (part.data) images.push({ type: "image_url", image_url: { url: `data:${part.mediaType};base64,${part.data}` } });
      } else out.push({ role: "tool", tool_call_id: part.callId, content: part.output || "(no output)" });
    }
    if (texts.length === 0 && images.length === 0) continue;
    const text = texts.join("\n\n");
    // Many chat templates fail on two user messages in a row.
    const last = out.at(-1);
    const before = last?.role === "user" ? last.content : null;
    // Many local servers read only plain text, so parts are for images alone.
    const content = images.length === 0 && (before === null || typeof before === "string")
      ? [before, text].filter((part) => part !== null).join("\n\n")
      : [...(typeof before === "string" ? [{ type: "text" as const, text: before }] : before ?? []), ...images, ...(text ? [{ type: "text" as const, text }] : [])];
    if (last?.role === "user") last.content = content;
    else out.push({ role: "user", content });
  }
  return out;
}

function toProviderError(
  error: unknown, key: string | undefined, endpoint: string, signal: AbortSignal, started: boolean,
): ProviderError {
  if (error instanceof ProviderError) return error;
  if (signal.aborted || error instanceof OpenAI.APIUserAbortError) {
    return new ProviderError("aborted", "Stopped.");
  }
  if (error instanceof OpenAI.APIConnectionError) {
    if (started) return new ProviderError("retry", `The connection to ${endpoint} was lost during the answer.`);
    return new ProviderError(
      "unreachable",
      `Could not reach the model server at ${endpoint}. Check that it is running and that the address in Settings is right.`,
    );
  }
  if (error instanceof OpenAI.APIError) {
    if (error.status !== undefined) {
      return fromStatus({ status: error.status, message: error.message, who: `The model server at ${endpoint}`, key });
    }
    const status = isOverflowText(error.message) ? 400 : 500;
    return fromStatus({ status, message: error.message, who: `The model server at ${endpoint}`, key });
  }
  const detail = error instanceof Error ? error.message : String(error);
  return new ProviderError("retry", `The answer from ${endpoint} was cut off or unreadable: ${redact(detail, [key]).slice(0, 300)}`);
}
