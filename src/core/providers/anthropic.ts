import Anthropic from "@anthropic-ai/sdk";
import { fromStatus, redact } from "./errors.ts";
import { costUsd } from "./prices.ts";
import { MAX_SDK_RETRIES, reportingFetch } from "./retries.ts";
import {
  LIST_TIMEOUT_MS, MAX_LISTED, ProviderError,
  type ListingProvider, type Message, type ModelProvider, type ModelRequest, type ModelResponse, type StopReason, type TokenUsage,
} from "./types.ts";

type Beta = typeof Anthropic.Beta.Messages;
type Content = Anthropic.Beta.Messages.BetaContentBlock;
type ContentParam = Anthropic.Beta.Messages.BetaContentBlockParam;
type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type StreamParams = Parameters<InstanceType<Beta>["stream"]>[0];

const NEVER = new AbortController().signal;
const DEFAULT_URL = "https://api.anthropic.com";
const MAX_TOKENS = 64_000;
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const UPDATES_BETA = "thinking-display-updates-2026-08-18";

/** Models from before adaptive thinking; they also have no effort setting. */
const LEGACY = /^claude-(3|(opus|sonnet)-4(-[015])?(-\d{8})?$|haiku-4)/;
/** Models whose declined requests the API can hand to another model. */
const HAS_FALLBACK = /^claude-(fable-5(-[12])?|mythos-5-[12]|opus-5(-[56])?|sonnet-5-[56])$/;
/** Models that write their notes between tool calls as "updates". */
const HAS_UPDATES = /^claude-(fable-5(-[12])?|mythos-5(-[12])?|opus-5-[56]|sonnet-5-[56])$/;

const STOP: Record<string, StopReason> = {
  end_turn: "end",
  stop_sequence: "end",
  tool_use: "tool-use",
  max_tokens: "max-tokens",
  refusal: "refusal",
  pause_turn: "pause",
  model_context_window_exceeded: "overflow",
};

export function createAnthropicProvider(opts: {
  model: string;
  key: string | undefined;
  baseUrl?: string;
}): ListingProvider {
  const { model, key } = opts;
  if (!key) {
    throw new ProviderError("missing-key", "No Anthropic API key is set. Add one in Settings to use this model.");
  }
  const baseURL = opts.baseUrl ?? DEFAULT_URL;
  // Everything the SDK would otherwise take from the environment is set here,
  // so a stray variable cannot redirect requests or turn on its logging.
  const retries = reportingFetch();
  const client = new Anthropic({ fetch: retries.fetch, maxRetries: MAX_SDK_RETRIES, apiKey: key, baseURL, logLevel: "off", openTelemetry: false });

  return {
    endpoint: baseURL,
    async stream(request) {
      const progress = { started: false };
      retries.listen(request.onRetry);
      try {
        return await run(client, model, request, progress);
      } catch (error) {
        throw toProviderError(error, key, request.signal, progress.started);
      }
    },
    async models() {
      const ids: string[] = [];
      try {
        for await (const { id } of client.models.list({ limit: 100 }, { timeout: LIST_TIMEOUT_MS, maxRetries: 0 })) {
          if (typeof id === "string") ids.push(id);
          if (ids.length >= MAX_LISTED) break;
        }
      } catch (error) {
        throw toProviderError(error, key, NEVER, false);
      }
      return ids;
    },
  };
}

function buildParams(model: string, request: ModelRequest): StreamParams {
  const betas: string[] = [];
  const params: StreamParams = {
    model,
    max_tokens: MAX_TOKENS,
    // One marker after tools and system, and a moving one on the last message.
    system: [{ type: "text", text: request.system, cache_control: { type: "ephemeral" } }],
    cache_control: { type: "ephemeral" },
    messages: toMessages(request.messages),
  };
  if (request.tools.length > 0) {
    params.tools = request.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.schema as Anthropic.Beta.Messages.BetaTool.InputSchema,
      eager_input_streaming: true,
    }));
  }
  if (!LEGACY.test(model)) {
    params.thinking = { type: "adaptive" };
    params.output_config = { effort: "high" };
    if (HAS_UPDATES.test(model)) {
      params.thinking.display = "updates";
      betas.push(UPDATES_BETA);
    }
  }
  if (HAS_FALLBACK.test(model)) {
    params.fallbacks = "default";
    betas.push(FALLBACK_BETA);
  }
  if (betas.length > 0) params.betas = betas;
  return params;
}

async function run(
  client: Anthropic, model: string, request: ModelRequest, progress: { started: boolean },
): Promise<ModelResponse> {
  const stream = client.beta.messages.stream(buildParams(model, request), { signal: request.signal });

  let text = "";
  let lastBlock = -1;
  const show = (index: number, delta: string) => {
    if (!delta) return;
    const gap = text && index !== lastBlock ? "\n\n" : "";
    lastBlock = index;
    text += gap + delta;
    request.onText(gap + delta);
  };
  for await (const event of stream) {
    progress.started = true;
    if (event.type !== "content_block_delta") continue;
    if (event.delta.type === "text_delta") show(event.index, event.delta.text);
    // Reasoning stays hidden; with display "updates" any text here is a note
    // written for the user.
    if (event.delta.type === "thinking_delta") show(event.index, event.delta.thinking);
  }
  const message = await stream.finalMessage();

  const content = replayable(message.content);
  const usage: TokenUsage = {
    inputTokens: message.usage.input_tokens,
    outputTokens: message.usage.output_tokens,
    cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: message.usage.cache_creation_input_tokens ?? 0,
  };
  const details = message.stop_details as { category?: string | null; explanation?: string | null } | null;
  return {
    text,
    toolCalls: content.flatMap((block) =>
      block.type === "tool_use" ? [{ id: block.id, name: block.name, input: block.input }] : [],
    ),
    stopReason: STOP[message.stop_reason ?? ""] ?? "other",
    stopDetail: details?.explanation ?? details?.category ?? message.stop_reason ?? undefined,
    usage,
    costUsd: totalCost(message, usage),
    ...(message.model !== model ? { servedBy: message.model } : {}),
    raw: content,
  };
}

/** A request that fell back is billed for each model that ran. */
function totalCost(message: Anthropic.Beta.Messages.BetaMessage, usage: TokenUsage): number | null {
  const attempts = (message.usage.iterations ?? []).filter(
    (i) => i.type === "message" || i.type === "fallback_message",
  );
  if (attempts.length < 2) return costUsd(message.model, usage);
  let total = 0;
  for (const a of attempts) {
    const cost = costUsd(a.model ?? message.model, {
      inputTokens: a.input_tokens,
      outputTokens: a.output_tokens,
      cacheReadTokens: a.cache_read_input_tokens,
      cacheWriteTokens: a.cache_creation_input_tokens,
    });
    if (cost === null) return null;
    total += cost;
  }
  return total;
}

/**
 * The content to send back next time: unchanged, except that after a switch to
 * another model in the middle of an answer the API wants the thinking and tool
 * calls of the model that declined left out. The "fallback" block stays.
 */
function replayable(content: Content[]): Content[] {
  const plain = JSON.parse(JSON.stringify(content)) as Content[];
  const last = plain.findLastIndex((block) => block.type === "fallback");
  return plain.filter((block, i) => i >= last || block.type === "text" || block.type === "fallback");
}

function toMessages(messages: Message[]): MessageParam[] {
  const out: MessageParam[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      const content: ContentParam[] = message.parts.flatMap((part): ContentParam[] => {
        if (part.type === "text") return part.text.trim() ? [{ type: "text", text: part.text }] : [];
        if (part.type === "image") {
          return part.data ? [{ type: "image", source: { type: "base64", media_type: part.mediaType, data: part.data } }] : [];
        }
        return [{
          type: "tool_result",
          tool_use_id: part.callId,
          content: part.output || "(no output)",
          is_error: part.isError,
        }];
      });
      if (content.length > 0) out.push({ role: "user", content });
      continue;
    }
    if (message.raw) {
      out.push({ role: "assistant", content: message.raw as ContentParam[] });
      continue;
    }
    const content: ContentParam[] = [];
    if (message.text.trim()) content.push({ type: "text", text: message.text.trimEnd() });
    for (const call of message.toolCalls) {
      content.push({ type: "tool_use", id: call.id, name: call.name, input: asObject(call.input) });
    }
    if (content.length > 0) out.push({ role: "assistant", content });
  }
  return out;
}

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function toProviderError(error: unknown, key: string, signal: AbortSignal, started: boolean): ProviderError {
  if (error instanceof ProviderError) return error;
  if (signal.aborted || error instanceof Anthropic.APIUserAbortError) {
    return new ProviderError("aborted", "Stopped.");
  }
  if (error instanceof Anthropic.APIConnectionError) {
    if (started) return new ProviderError("retry", "The connection to Anthropic was lost during the answer.");
    return new ProviderError("unreachable", "Could not reach the Anthropic API. Check the internet connection.");
  }
  if (error instanceof Anthropic.APIError) {
    const body = error.error as { error?: { message?: string } } | undefined;
    const message = body?.error?.message ?? error.message;
    // An error event inside a stream that had already begun has no status.
    if (error.status === undefined) {
      if (error.type === "invalid_request_error") {
        return fromStatus({ status: 400, message, who: "Anthropic", key });
      }
      return new ProviderError("retry", `Anthropic broke off the answer: ${redact(message, [key]).slice(0, 300)}`);
    }
    return fromStatus({ status: error.status, message, who: "Anthropic", key });
  }
  // What is left is a tool input the SDK could not parse, or a dropped stream.
  const detail = error instanceof Error ? error.message : String(error);
  return new ProviderError("retry", `The answer from Anthropic was cut off or unreadable: ${redact(detail, [key]).slice(0, 300)}`);
}
