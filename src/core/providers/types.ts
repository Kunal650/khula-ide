/** The one shape the agent uses to talk to a model, whatever the vendor. */
import type { ImageType, ModelConfig } from "../../shared/protocol.ts";

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema of the input object. */
  schema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
  /** Set when the arguments were not valid JSON: the text as received. */
  invalid?: string;
}

export interface ToolResult {
  type: "tool-result";
  callId: string;
  output: string;
  isError: boolean;
}

export interface ImagePart {
  type: "image";
  id: string;
  mediaType: ImageType;
  /** Base64. Filled in only for sending; the history on disk does not hold it. */
  data?: string;
}

export type UserPart = { type: "text"; text: string } | ImagePart | ToolResult;

export type Message =
  | { role: "user"; parts: UserPart[] }
  | {
      role: "assistant";
      text: string;
      toolCalls: ToolCall[];
      /** The vendor's own content, sent back unchanged when still valid. */
      raw?: unknown;
      /** Names the conditions (model, system prompt, tools) `raw` is valid for. */
      rawKey?: string;
    };

export type StopReason =
  | "end" | "tool-use" | "max-tokens" | "refusal" | "pause" | "overflow" | "other";

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface ModelRequest {
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  signal: AbortSignal;
  onText: (delta: string) => void;
  /** Called when the server failed and the request is about to be repeated. */
  onRetry?: (reason: string) => void;
}

export interface ModelResponse {
  text: string;
  toolCalls: ToolCall[];
  stopReason: StopReason;
  /** Extra information about the stop, for people. */
  stopDetail?: string;
  /** null when the server did not report it. */
  usage: TokenUsage | null;
  costUsd: number | null;
  /** The model that answered, when it is not the requested one. */
  servedBy?: string;
  raw?: unknown;
}

export interface ModelProvider {
  /** Where requests go, for the activity log. Holds no credentials. */
  readonly endpoint: string;
  stream(request: ModelRequest): Promise<ModelResponse>;
}

export interface ListingProvider extends ModelProvider {
  /** Ids of the models the server says it has. */
  models(): Promise<string[]>;
}

/** Enough for any vendor; a server that never stops listing is cut off here. */
export const MAX_LISTED = 1000;
export const LIST_TIMEOUT_MS = 20_000;

export type ProviderFactory = (config: ModelConfig, key: string | undefined) => ModelProvider;

export type ProviderErrorKind =
  | "missing-key" | "bad-key" | "rate-limit" | "unreachable" | "overflow"
  /** The stream broke or a tool input could not be read. Safe to send again. */
  | "retry"
  | "bad-request" | "server" | "aborted" | "unknown";

/** Its message is written for people and never holds a key. */
export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  constructor(kind: ProviderErrorKind, message: string) {
    super(message);
    this.name = "ProviderError";
    this.kind = kind;
  }
}
