import { checkModel } from "../../src/core/providers/check.ts";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { createAnthropicProvider } from "../../src/core/providers/anthropic.ts";
import { duration } from "../../src/core/agent/session.ts";
import { createProvider, listModels } from "../../src/core/providers/index.ts";
import { createOpenAiProvider } from "../../src/core/providers/openai.ts";
import { costUsd, hostedCostUsd } from "../../src/core/providers/prices.ts";
import type { Message, ModelProvider, ModelRequest } from "../../src/core/providers/types.ts";
import { harness, onCleanup, until } from "./helpers.ts";

type Handler = (body: any, res: ServerResponse, req: IncomingMessage) => void;

/** A real HTTP server that answers with the given handlers, in order. */
async function server(...handlers: Handler[]) {
  const seen: { body: any; headers: IncomingMessage["headers"]; url: string }[] = [];
  const http = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : null;
    seen.push({ body, headers: req.headers, url: req.url ?? "" });
    (handlers.length > 1 ? handlers.shift()! : handlers[0]!)(body, res, req);
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  onCleanup(() => {
    http.closeAllConnections();
    http.close();
  });
  return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, seen };
}

const fail = (status: number, body: unknown): Handler => (_, res) =>
  res.writeHead(status, { "content-type": "application/json", "x-should-retry": "false" }).end(JSON.stringify(body));

const request = (extra: Partial<ModelRequest> = {}): ModelRequest => ({
  system: "SYSTEM", messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
  tools: [{ name: "read_file", description: "d", schema: { type: "object", properties: {} } }],
  signal: new AbortController().signal, onText: () => {}, ...extra,
});
const kind = (provider: ModelProvider, extra?: Partial<ModelRequest>) =>
  provider.stream(request(extra)).then(() => "ok", (error) => `${error.name}:${error.kind}`);

// ------------------------------------------------------------------ Anthropic

type Block = { start: Record<string, unknown>; deltas?: Record<string, unknown>[] };
const textBlock = (text: string): Block => ({ start: { type: "text", text: "" }, deltas: [{ type: "text_delta", text }] });
const toolBlock = (id: string, name: string, ...json: string[]): Block => ({
  start: { type: "tool_use", id, name, input: {} }, deltas: json.map((partial_json) => ({ type: "input_json_delta", partial_json })),
});
const thinkingBlock = (signature: string, thinking = ""): Block => ({
  start: { type: "thinking", thinking: "", signature: "" },
  deltas: [...(thinking ? [{ type: "thinking_delta", thinking }] : []), { type: "signature_delta", signature }],
});

function anthropic(stop_reason: string, blocks: Block[], more: { stop_details?: unknown; model?: string; usage?: object } = {}): Handler {
  return (body, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    const usage = { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 1000, cache_creation_input_tokens: 100, ...more.usage };
    send("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model: more.model ?? body.model, content: [], stop_reason: null, stop_sequence: null, usage } });
    blocks.forEach(({ start, deltas = [] }, index) => {
      send("content_block_start", { index, content_block: start });
      for (const delta of deltas) send("content_block_delta", { index, delta });
      send("content_block_stop", { index });
    });
    send("message_delta", { delta: { stop_reason, stop_sequence: null, stop_details: more.stop_details ?? null }, usage: { output_tokens: 20 } });
    send("message_stop", {});
    res.end();
  };
}
const claude = (baseUrl: string, model = "claude-opus-5-6", key = "sk-ant-REDACTED") => createAnthropicProvider({ model, key, baseUrl });

describe("Anthropic", () => {
  test("sends the documented request and reads the stream", async () => {
    const s = await server(anthropic("tool_use", [
      thinkingBlock("sig1"), thinkingBlock("sig2", "Looking at the file."), textBlock("Reading."), toolBlock("toolu_1", "read_file", "{\"path\":", "\"a.txt\"}"),
    ]));
    let streamed = "";
    const response = await claude(s.url).stream(request({ onText: (t) => (streamed += t) }));
    const { body, headers } = s.seen[0]!;
    expect(body).toMatchObject({
      model: "claude-opus-5-6", max_tokens: 64000, stream: true, thinking: { type: "adaptive" }, output_config: { effort: "high" },
      cache_control: { type: "ephemeral" }, fallbacks: "default",
      system: [{ type: "text", text: "SYSTEM", cache_control: { type: "ephemeral" } }],
      tools: [{ name: "read_file", eager_input_streaming: true }],
    });
    expect(Object.keys(body).filter((k) => ["temperature", "top_p", "top_k", "tool_choice", "betas"].includes(k))).toEqual([]);
    expect(JSON.stringify(body)).not.toContain("budget_tokens");
    expect(headers["anthropic-beta"]).toContain("server-side-fallback-2026-07-01");
    expect(headers.authorization ?? headers["x-api-key"]).toMatch(/^(Bearer )?sk-ant-REDACTED$/);
    expect(response).toMatchObject({
      stopReason: "tool-use", toolCalls: [{ id: "toolu_1", name: "read_file", input: { path: "a.txt" } }],
      usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 1000, cacheWriteTokens: 100 },
    });
    expect(streamed).toBe("Looking at the file.\n\nReading.");
    expect(response.text).toBe(streamed);
    expect(response.raw).toEqual([
      { type: "thinking", thinking: "", signature: "sig1" }, { type: "thinking", thinking: "Looking at the file.", signature: "sig2" },
      { type: "text", text: "Reading." }, { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.txt" } },
    ]);
    expect(response.costUsd).toBeCloseTo((10 * 4 + 100 * 5 + 1000 * 0.2 + 20 * 20) / 1e6, 12);
  });

  test("older models get neither adaptive thinking nor fallbacks", async () => {
    const s = await server(anthropic("end_turn", [textBlock("x")]));
    await claude(s.url, "claude-haiku-4-5").stream(request());
    await claude(s.url, "claude-opus-4-8").stream(request());
    await claude(s.url, "claude-haiku-5-5").stream(request());
    const [old, opus48, haiku55] = s.seen.map((r) => r.body);
    expect(old.thinking ?? old.output_config ?? old.fallbacks).toBeUndefined();
    expect(opus48).toMatchObject({ thinking: { type: "adaptive" }, output_config: { effort: "high" } });
    expect(opus48.fallbacks ?? haiku55.fallbacks).toBeUndefined();
    expect(haiku55.thinking).toEqual({ type: "adaptive" });
  });

  test("messages: raw content unchanged, neutral parts rebuilt, results in one message", async () => {
    const s = await server(anthropic("end_turn", [textBlock("x")]));
    const raw = [{ type: "thinking", thinking: "", signature: "s" }, { type: "tool_use", id: "t1", name: "n", input: {} }];
    const messages: Message[] = [
      { role: "user", parts: [{ type: "text", text: "q" }] },
      { role: "assistant", text: "", toolCalls: [{ id: "t1", name: "n", input: {} }], raw },
      { role: "user", parts: [
        { type: "tool-result", callId: "t1", output: "", isError: false }, { type: "tool-result", callId: "t2", output: "no", isError: true }, { type: "text", text: "note" },
      ] },
      { role: "assistant", text: "Hm \n", toolCalls: [{ id: "t3", name: "n", input: "odd" }] },
    ];
    await claude(s.url).stream(request({ messages }));
    expect(s.seen[0]!.body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "q" }] },
      { role: "assistant", content: raw },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "t1", content: "(no output)", is_error: false },
        { type: "tool_result", tool_use_id: "t2", content: "no", is_error: true }, { type: "text", text: "note" },
      ] },
      { role: "assistant", content: [{ type: "text", text: "Hm" }, { type: "tool_use", id: "t3", name: "n", input: {} }] },
    ]);
  });

  test("messages: an image is an image block", async () => {
    const s = await server(anthropic("end_turn", [textBlock("x")]));
    await claude(s.url).stream(request({ messages: [{ role: "user", parts: [{ type: "image", id: "i", mediaType: "image/jpeg", data: "AAAA" }] }] }));
    expect(s.seen[0]!.body.messages[0].content[0]).toMatchObject({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } });
  });

  test("after a fallback in mid-answer, what the first model left unfinished is not replayed", async () => {
    const fallback = { type: "fallback", from: { model: "claude-opus-5-6" }, to: { model: "claude-sonnet-5-5" }, trigger: null };
    const iterations = [
      { type: "message", model: "claude-opus-5-6", input_tokens: 1e6, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null },
      { type: "fallback_message", model: "claude-sonnet-5-5", input_tokens: 1e6, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null },
    ];
    const s = await server(anthropic("tool_use", [
      thinkingBlock("old"), textBlock("Part"), toolBlock("t0", "read_file", "{}"), { start: fallback }, thinkingBlock("new"), toolBlock("t1", "read_file", "{}"),
    ], { model: "claude-sonnet-5-5", usage: { iterations } }));
    const response = await claude(s.url).stream(request());
    expect((response.raw as { type: string }[]).map((b) => b.type)).toEqual(["text", "fallback", "thinking", "tool_use"]);
    expect(response.toolCalls.map((c) => c.id)).toEqual(["t1"]);
    expect(response.servedBy).toBe("claude-sonnet-5-5");
    expect(response.costUsd).toBeCloseTo(4 + 2, 9);
  });

  test("stop reasons", async () => {
    const s = await server(
      anthropic("refusal", [], { stop_details: { type: "refusal", category: "cyber", explanation: null } }),
      anthropic("max_tokens", [textBlock("x")]), anthropic("pause_turn", [textBlock("x")]),
      anthropic("model_context_window_exceeded", []), anthropic("schema_enforcement_failed", []),
    );
    const reasons = [];
    for (let i = 0; i < 5; i++) reasons.push(await claude(s.url).stream(request()));
    expect(reasons.map((r) => r.stopReason)).toEqual(["refusal", "max-tokens", "pause", "overflow", "other"]);
    expect(reasons[0]!.stopDetail).toBe("cyber");
  });

  test("errors are typed and never show the key", async () => {
    const error = (type: string, message: string) => ({ type: "error", error: { type, message } });
    const cases: [Handler, string][] = [
      [fail(401, error("authentication_error", "invalid x-api-key sk-ant-REDACTED")), "bad-key"],
      [fail(429, error("rate_limit_error", "slow down")), "rate-limit"],
      [fail(400, error("invalid_request_error", "prompt is too long: 300000 tokens > 200000 maximum")), "overflow"],
      [fail(400, error("invalid_request_error", "bad field, key sk-ant-REDACTED")), "bad-request"],
      [fail(529, error("overloaded_error", "Overloaded")), "server"],
      [anthropic("tool_use", [toolBlock("t", "read_file", "{\"path\": nonsense nonsense}")]), "retry"],
      [(_, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}\n\n");
        res.end();
      }, "retry"],
      [(_, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"m\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"m\",\"content\":[],\"usage\":{\"input_tokens\":1,\"output_tokens\":1}}}\n\n");
        setTimeout(() => res.destroy(), 20);
      }, "retry"],
    ];
    for (const [handler, expected] of cases) {
      const s = await server(handler);
      const e = await claude(s.url).stream(request()).then(() => null, (x) => x);
      expect(`${e?.kind}`, String(e?.message)).toBe(expected);
      expect(e.message).not.toContain("sk-ant-REDACTED");
    }
    expect(() => createProvider({ provider: "anthropic", model: "claude-opus-5-6" }, undefined)).toThrow(expect.objectContaining({ kind: "missing-key" }));
    expect(await kind(claude("http://127.0.0.1:9"))).toBe("ProviderError:unreachable");
  });

  test("abort closes the connection", async () => {
    let closed = false;
    const s = await server((_, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": hello\n\n");
      res.on("close", () => (closed = true));
    });
    const controller = new AbortController();
    const result = kind(claude(s.url), { signal: controller.signal });
    await until(() => s.seen.length > 0);
    setTimeout(() => controller.abort(), 20);
    expect(await result).toBe("ProviderError:aborted");
    await until(() => closed);
  });
});

describe("the list of models", () => {
  const json = (body: unknown): Handler => (_, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));

  test("Gemini's names lose their prefix, and models that cannot chat are left out", async () => {
    const { url, seen } = await server(json({ object: "list", data: ["models/gemini-b", "models/gemini-embedding-2", "models/gemini-a", "models/gemini-a", "models/veo-4", "models/gemini-3.8-flash-tts"].map((id) => ({ id })) }));
    expect(await listModels({ provider: "openai-compatible", model: "", baseUrl: `${url}/v1` }, "k")).toEqual(["gemini-a", "gemini-b"]);
    expect(seen[0]).toMatchObject({ url: "/v1/models", headers: { authorization: "Bearer k" } });
  });

  test("Anthropic's pages are joined", async () => {
    const { url } = await server(
      json({ data: [{ id: "claude-b" }], has_more: true, first_id: "claude-b", last_id: "claude-b" }),
      json({ data: [{ id: "claude-a" }], has_more: false, first_id: "claude-a", last_id: "claude-a" }));
    expect(await createAnthropicProvider({ model: "", key: "k", baseUrl: url }).models()).toEqual(["claude-b", "claude-a"]);
  });

  test("errors are for people and never show the key", async () => {
    const { url } = await server(fail(401, { error: { message: "bad key secret-key" } }));
    const error = await listModels({ provider: "openai-compatible", model: "", baseUrl: url }, "secret-key").catch((e: Error) => e);
    expect(error).toMatchObject({ kind: "bad-key" });
    expect((error as Error).message).not.toContain("secret-key");
    await expect(listModels({ provider: "anthropic", model: "" }, undefined)).rejects.toMatchObject({ kind: "missing-key" });
  });
});

describe("the check in Settings", () => {
  const list = (...ids: string[]): Handler => (_, res) =>
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: ids.map((id) => ({ id })) }));
  const check = async (handler: Handler, options: { model?: string; key?: string | undefined; path?: string } = {}) => {
    const { url, seen } = await server(handler);
    const key = "key" in options ? options.key : "secret-key";
    const answer = await checkModel({ provider: "openai-compatible", model: options.model ?? "good", baseUrl: `${url}${options.path ?? "/v1"}` }, key);
    expect(answer.message).not.toContain("secret-key");
    expect(seen.map((request) => request.url)).toEqual([`${options.path ?? "/v1"}/models`]); // Nothing that costs money.
    return answer;
  };

  test("a model that is there", async () => {
    expect((await check(list("other", "good"))).result).toBe("ok");
    expect((await check(list("models/good"))).result).toBe("ok");
    expect((await check(list("good:latest"))).result).toBe("ok");
    expect((await check(list("good-20261010"))).result).toBe("ok");
  });

  test("a wrong name comes with the nearest ones", async () => {
    expect(await check(list("fast-lite", "fast-pro", "x"), { model: "fast-light" })).toEqual({
      result: "failed", message: "The server answers, but it has no model named \"fast-light\". It has: fast-pro, fast-lite.",
    });
  });

  test("a missing key and a wrong one are told apart, also the way Gemini says it", async () => {
    expect((await check(fail(401, { error: { message: "no" } }), { key: undefined })).message).toContain("asks for an API key");
    expect((await check(fail(401, { error: { message: "no secret-key" } }))).message).toContain("does not accept the saved API key");
    expect((await check(fail(400, [{ error: { message: "API key not valid. Please pass a valid API key." } }]))).message).toContain("does not accept the saved API key");
  });

  test("a wrong address", async () => {
    expect(await check(fail(404, "not found"), { path: "" })).toMatchObject({ result: "failed", message: expect.stringContaining("ends in /v1") });
    expect(await check(fail(404, "not found"))).toMatchObject({ result: "unknown" });
    expect(await check((_, res) => res.writeHead(200, { "content-type": "text/html" }).end("<h1>Router</h1>"))).not.toMatchObject({ result: "ok" });
    expect(await checkModel({ provider: "openai-compatible", model: "m", baseUrl: "http://127.0.0.1:9/v1" }, undefined))
      .toMatchObject({ result: "failed", message: expect.stringContaining("Could not reach") });
  });
});

test("durations", () => {
  expect([0.04, 3.21, 59.99, 196.4].map(duration)).toEqual(["0.0 s", "3.2 s", "1 min 0 s", "3 min 16 s"]);
});

test("prices", () => {
  const million = { inputTokens: 1e6, outputTokens: 1e6, cacheReadTokens: 0, cacheWriteTokens: 0 };
  expect(costUsd("claude-sonnet-5-6", million)).toBeCloseTo(12);
  expect(costUsd("claude-haiku-4-5-20251001", million)).toBeCloseTo(6);
  expect(costUsd("claude-haiku-5-5", { ...million, inputTokens: 100_000, outputTokens: 0 })).toBeCloseTo(0.01);
  expect(costUsd("claude-haiku-5-5", million)).toBeCloseTo(3);
  expect(costUsd("llama3", million)).toBeNull();
  expect(costUsd("constructor", million)).toBeNull();
  const google = "generativelanguage.googleapis.com";
  expect(hostedCostUsd(google, "gemini-4-hydrogen", million)).toBeCloseTo(9);
  expect(hostedCostUsd(google, "models/gemini-3.1-pro-preview", { ...million, inputTokens: 100_000 })).toBeCloseTo(0.2 + 12);
  expect(hostedCostUsd(google, "gemini-3.1-pro-preview", million)).toBeCloseTo(4 + 18);
  expect(hostedCostUsd("api.openai.com", "gpt-6-luna-2026-11-01", { ...million, inputTokens: 0, cacheWriteTokens: 100_000 })).toBeCloseTo(0.0125 + 0.5);
  expect(hostedCostUsd("api.openai.com", "gpt-6.2-sol", million)).toBeCloseTo(4 + 15);
  // The same name on another server has another price, or none.
  expect(hostedCostUsd("localhost", "gpt-6.2-sol", million)).toBeNull();
  expect(hostedCostUsd("constructor", "x", million)).toBeNull();
  expect(hostedCostUsd("api.openai.com", "constructor", million)).toBeNull();
});

// ---------------------------------------------------------- OpenAI-compatible

function openai(...chunks: object[]): Handler {
  return (_, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const chunk of chunks) res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", ...chunk })}\n\n`);
    res.end("data: [DONE]\n\n");
  };
}
const delta = (d: object, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta: d, finish_reason }] });
const toolDelta = (part: object, finish: string | null = null) => delta({ tool_calls: [part] }, finish);
const local = (url: string, key?: string) => createOpenAiProvider({ model: "m", key, baseUrl: `${url}/v1` });

describe("OpenAI-compatible", () => {
  test("works without a key and joins streamed tool calls", async () => {
    const s = await server(openai(
      delta({ role: "assistant", content: "Let me " }), delta({ content: "look." }),
      toolDelta({ index: 0, id: "a", type: "function", function: { name: "read_file", arguments: "" } }),
      toolDelta({ index: 0, function: { arguments: "{\"path\":" } }),
      toolDelta({ index: 1, id: "b", type: "function", function: { name: "list_dir", arguments: "{}" } }),
      toolDelta({ index: 0, function: { arguments: "\"a\"}" } }),
      delta({}, "tool_calls"),
      { choices: [], usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55, prompt_tokens_details: { cached_tokens: 20 } } },
    ));
    let streamed = "";
    const response = await local(s.url).stream(request({ onText: (t) => (streamed += t) }));
    expect(streamed).toBe("Let me look.");
    expect(response).toMatchObject({
      text: "Let me look.", stopReason: "tool-use", costUsd: null,
      toolCalls: [{ id: "a", name: "read_file", input: { path: "a" } }, { id: "b", name: "list_dir", input: {} }],
      usage: { inputTokens: 30, outputTokens: 5, cacheReadTokens: 20, cacheWriteTokens: 0 },
    });
    expect(s.seen[0]).toMatchObject({ url: "/v1/chat/completions", body: { stream: true, tools: [{ type: "function", function: { name: "read_file" } }] } });
    expect(s.seen[0]!.headers.authorization).toBe("Bearer no-key");
  });

  test("copes with the habits of local servers", async () => {
    const s = await server(
      // Whole calls at once, all with index 0, "stop" as the reason, no usage.
      openai(
        toolDelta({ index: 0, id: "a", function: { name: "x", arguments: "{\"n\":1}" } }),
        toolDelta({ index: 0, id: "b", function: { name: "x", arguments: "{\"n\":2}" } }, "stop"),
      ),
      // No index, no id, an object as arguments; then broken JSON.
      openai(
        toolDelta({ function: { name: "x", arguments: { n: 3 } } }),
        toolDelta({ function: { name: "y", arguments: "{\"n\": " } }, "tool_calls"),
      ),
      openai(toolDelta({ index: 0, id: "a b:1", function: { name: "x" } }, "length")),
    );
    const first = await local(s.url).stream(request());
    expect(first).toMatchObject({ stopReason: "tool-use", usage: null, toolCalls: [{ id: "a", input: { n: 1 } }, { id: "b", input: { n: 2 } }] });
    const second = await local(s.url).stream(request());
    expect(second.toolCalls).toMatchObject([{ name: "x", input: { n: 3 } }, { name: "y", input: {}, invalid: "{\"n\": " }]);
    expect(new Set(second.toolCalls.map((c) => c.id)).size).toBe(2);
    expect(await local(s.url).stream(request())).toMatchObject({ stopReason: "max-tokens", toolCalls: [{ id: "a_b_1" }] });
  });

  test("messages: one tool message per result, user texts joined", async () => {
    const s = await server(openai(delta({ content: "ok" }, "stop")));
    await local(s.url, "secret-key").stream(request({ messages: [
      { role: "user", parts: [{ type: "text", text: "a" }] }, { role: "user", parts: [{ type: "text", text: "b" }] },
      { role: "assistant", text: "", toolCalls: [{ id: "t1", name: "n", input: { x: 1 } }], raw: [{ type: "thinking" }] },
      { role: "user", parts: [{ type: "tool-result", callId: "t1", output: "out", isError: false }, { type: "text", text: "note" }] },
    ] }));
    expect(s.seen[0]!.headers.authorization).toBe("Bearer secret-key");
    expect(s.seen[0]!.body.messages).toEqual([
      { role: "system", content: "SYSTEM" }, { role: "user", content: "a\n\nb" },
      { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "n", arguments: "{\"x\":1}" } }] },
      { role: "tool", tool_call_id: "t1", content: "out" }, { role: "user", content: "note" },
    ]);
  });

  test("images are parts beside the text, also when two messages are joined", async () => {
    const s = await server(openai(delta({ content: "ok" }, "stop")));
    await local(s.url).stream(request({ messages: [
      { role: "user", parts: [{ type: "text", text: "a" }] },
      { role: "user", parts: [{ type: "image", id: "i", mediaType: "image/png", data: "AAAA" }, { type: "text", text: "b" }] },
      { role: "user", parts: [{ type: "text", text: "c" }] },
    ] }));
    expect(s.seen[0]!.body.messages.slice(1)).toEqual([{ role: "user", content: [
      { type: "text", text: "a" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      { type: "text", text: "b" }, { type: "text", text: "c" },
    ] }]);
  });

  test("errors", async () => {
    const s = await server(
      fail(401, { error: { message: "Incorrect API key: secret-key" } }),
      fail(429, { error: { message: "slow" } }),
      fail(400, { error: { message: "This model's maximum context length is 8192 tokens" } }),
      fail(404, { error: { message: "model 'm' not found" } }),
      (_, res) => res.writeHead(200, { "content-type": "text/event-stream" }).end("data: {not json\n\n"),
      (_, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.write("data: "); setTimeout(() => res.destroy(), 20); },
    );
    const kinds = [];
    for (let i = 0; i < 6; i++) kinds.push(await kind(local(s.url, "secret-key")));
    expect(kinds.map((k) => k.split(":")[1])).toEqual(["bad-key", "rate-limit", "overflow", "bad-request", "retry", "retry"]);
    const gone = await createOpenAiProvider({ model: "m", key: undefined, baseUrl: "http://user:pw@127.0.0.1:9/v1?token=t" })
      .stream(request()).catch((e) => e);
    expect(gone.kind).toBe("unreachable");
    expect(gone.message).toContain("http://127.0.0.1:9/v1");
    expect(gone.message).not.toMatch(/pw|token/);
    expect(() => createProvider({ provider: "openai-compatible", model: "m" }, undefined)).toThrow(expect.objectContaining({ kind: "missing-key" }));
    expect(() => createProvider({ provider: "openai-compatible", model: "m", baseUrl: "localhost" }, undefined)).toThrow(expect.objectContaining({ kind: "bad-request" }));
  });
});

// ------------------------------------------------------------ whole sessions

describe("a session over HTTP", () => {
  test("an OpenAI-compatible server drives an approved edit", async () => {
    const s = await server(
      openai(toolDelta({ index: 0, id: "a", function: { name: "write_file", arguments: "{\"path\":\"a.txt\",\"content\":\"hello\"}" } }, "tool_calls")),
      openai(delta({ content: "Written." }, "stop")),
    );
    const h = await harness({ real: true });
    h.model = { provider: "openai-compatible", model: "m", baseUrl: `${s.url}/v1` };
    await h.reply(await h.runUntilAsked(), { decision: "allow" });
    const state = await h.idle();
    expect(await h.read("a.txt")).toBe("hello");
    expect(state.transcript.at(-1)).toMatchObject({ type: "assistant", text: "Written." });
    expect(state.usage.estimatedCostUsd).toBeNull();
    expect(s.seen[1]!.body.messages.at(-1)).toEqual({ role: "tool", tool_call_id: "a", content: "Created a.txt." });
  });

  test("says that a busy server is being tried again", async () => {
    const busy: Handler = (_, res) => res.writeHead(503, { "retry-after-ms": "10" }).end("{}");
    const s = await server(busy, openai(delta({ content: "Hi" }, "stop")));
    const h = await harness({ real: true });
    h.model = { provider: "openai-compatible", model: "m", baseUrl: `${s.url}/v1` };
    const { transcript } = await h.run();
    expect(transcript.slice(-2)).toMatchObject([
      { type: "notice", level: "info", text: expect.stringContaining("busy or has a problem (503). Trying again") },
      { type: "assistant", text: "Hi" },
    ]);
  });

  test("a limit says why, without a Google key", async () => {
    const other = `AIza${"x".repeat(35)}`;
    const s = await server(fail(429, { error: { message: `Quota exceeded for ${other}` } }));
    const error = await local(s.url).stream(request()).catch((e) => e);
    expect(error.message).toContain("Quota exceeded for [redacted]");
  });

  test("a Gemini thought signature goes back with its call, and not to another model", async () => {
    const extra_content = { google: { thought_signature: "sigA" } };
    const s = await server(
      openai(
        toolDelta({ index: 0, id: "a", function: { name: "list_dir", arguments: "{}" }, extra_content }),
        toolDelta({ index: 1, id: "b", function: { name: "list_dir", arguments: "{}" } }, "tool_calls"),
      ),
      openai(delta({ content: "Empty." }, "stop")),
      openai(delta({ content: "Hi." }, "stop")),
    );
    const h = await harness({ real: true });
    h.model = { provider: "openai-compatible", model: "m", baseUrl: `${s.url}/v1` };
    await h.run();
    const calls = s.seen[1]!.body.messages.find((m: any) => m.tool_calls).tool_calls;
    expect(calls[0].extra_content).toEqual(extra_content);
    expect(calls[1]).not.toHaveProperty("extra_content");
    h.model.model = "other";
    await h.run("again");
    expect(JSON.stringify(s.seen[2]!.body)).not.toContain("sigA");
  });

  test("Anthropic thinking goes back unchanged, and is left out when the model changes", async () => {
    const s = await server(
      anthropic("tool_use", [thinkingBlock("sig1"), toolBlock("t1", "list_dir", "{}")]), anthropic("end_turn", [thinkingBlock("sig2"), textBlock("Empty.")]),
    );
    const h = await harness({ providerFactory: (config) => claude(s.url, config.model) });
    h.model = { provider: "anthropic", model: "claude-opus-5-6" };
    await h.run();
    h.restart();
    await h.run("more");
    const [first, second, third] = s.seen.map((r) => r.body);
    // Append-only: each request begins with exactly what the last one held.
    expect(second.messages.slice(0, first.messages.length)).toEqual(first.messages);
    expect(third.messages.slice(0, second.messages.length)).toEqual(second.messages);
    expect([third.system, third.tools]).toEqual([first.system, first.tools]);
    expect(third.messages.flatMap((m: any) => m.content).filter((b: any) => b.type === "thinking").map((b: any) => b.signature)).toEqual(["sig1", "sig2"]);
    h.model.model = "claude-sonnet-5-6";
    await h.run("other model");
    expect(JSON.stringify(s.seen.at(-1)!.body.messages)).not.toContain("thinking");
    expect((await h.state()).usage.estimatedCostUsd).toBeGreaterThan(0);
  });

  test("errors arrive as notices, without the key, and the next message works", async () => {
    const key = "sk-local-0123456789abcdef";
    const s = await server(fail(400, { error: { message: `nope ${key}` } }), openai(delta({ content: "Hi" }, "stop")));
    const h = await harness({ real: true });
    h.keys["openai-compatible"] = key;
    h.model = { provider: "openai-compatible", model: "m", baseUrl: `${s.url}/v1` };
    expect((await h.run()).transcript.at(-1)).toMatchObject({ type: "notice", level: "error", text: expect.stringContaining("[redacted]") });
    expect((await h.run()).transcript.at(-1)).toMatchObject({ type: "assistant", text: "Hi" });
    h.model = { provider: "anthropic", model: "claude-opus-5-6" };
    expect((await h.run()).transcript.at(-1)).toMatchObject({ type: "notice", text: expect.stringContaining("No Anthropic API key") });
    const files = await readdir(h.dataDir, { recursive: true, withFileTypes: true });
    for (const f of files.filter((x) => x.isFile())) {
      expect(await readFile(path.join(f.parentPath, f.name), "utf8")).not.toContain(key);
    }
  });
});
