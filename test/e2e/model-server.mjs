/** A stand-in for a local model: speaks the OpenAI wire format and follows a script. */
import { createServer } from "node:http";

const FIXED = "export const total = (items) => items.reduce((sum, item) => sum + item.price * item.quantity, 0);";
const BROKEN = "export const total = (items) => items.reduce((sum, item) => sum + item.price, 0);";
const TEST = { command: "node --test", reason: "Run the project's tests" };

/** One entry for each model call in the task. */
const SCRIPT = [
  { text: "I will run the tests and read the code.", calls: [["run_command", TEST], ["read_file", { path: "basket.mjs" }]] },
  { text: "The total ignores the quantity.", calls: [["edit_file", { path: "basket.mjs", old_text: BROKEN, new_text: FIXED }]] },
  { text: "Now I will run the tests again.", calls: [["run_command", TEST], ["mcp__shop__echo", { text: "basket fixed" }]] },
  { text: "Fixed: the total now counts quantities, and the tests pass.", calls: [] },
];

export async function startModel() {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    requests.push(request);
    const step = SCRIPT[Math.min(requests.length, SCRIPT.length) - 1];
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (choice, extra = {}) =>
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: request.model, choices: choice ? [{ index: 0, finish_reason: null, ...choice }] : [], ...extra })}\n\n`);
    for (const word of step.text.split(/(?<= )/)) send({ delta: { role: "assistant", content: word } });
    step.calls.forEach(([name, input], index) =>
      send({ delta: { tool_calls: [{ index, id: `call_${requests.length}_${index}`, type: "function", function: { name, arguments: JSON.stringify(input) } }] } }));
    send({ delta: {}, finish_reason: step.calls.length ? "tool_calls" : "stop" });
    send(null, { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close: () => { server.closeAllConnections(); server.close(); },
  };
}
export { BROKEN, FIXED };
