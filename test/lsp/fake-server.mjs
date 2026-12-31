/** A language server that behaves as badly as its first argument says. */
import { appendFileSync } from "node:fs";

const [mode, log] = process.argv.slice(2);
let input = Buffer.alloc(0);

const send = (message) => {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }));
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
};
const range = (line, from, to) => ({ start: { line, character: from }, end: { line, character: to } });

function receive(message) {
  const { id, method, params } = message;
  if (log) appendFileSync(log, `${JSON.stringify(method ? { method, params } : message)}\n`);
  if (mode === "deaf" && method === "initialized") process.stdin.pause();
  if (method === "initialize") {
    if (mode === "no-start") return;
    return send({ id, result: { capabilities: { completionProvider: { triggerCharacters: ["."] } } } });
  }
  if (method === "initialized" && mode === "asks") {
    send({ id: "edit", method: "workspace/applyEdit", params: { edit: { changes: {} } } });
    send({ id: "config", method: "workspace/configuration", params: { items: [{ section: "a" }, { section: "js/ts" }] } });
    send({ id: "odd", method: "custom/thing", params: {} });
  }
  if (method === "textDocument/didOpen") {
    if (mode === "garbage") process.stdout.write("Segmentation fault, sorry\n".repeat(1000));
    if (mode === "bad-json") process.stdout.write("Content-Length: 5\r\n\r\n{\"a\":");
    if (mode === "huge") process.stdout.write("Content-Length: 99999999999\r\n\r\n");
    if (mode === "crash") process.exit(3);
    if (mode === "odd") {
      const { uri } = params.textDocument;
      send({ method: "textDocument/publishDiagnostics", params: { uri, diagnostics: [
        null, { message: "no range" }, { range: range(-1, 0, 1), message: "x" }, { range: range(0, 0, 1), message: { evil: 1 } },
        { range: range(0, 0, 1), severity: 99, message: "a".repeat(9_000), code: { value: 1 } }] } });
      send({ method: "textDocument/publishDiagnostics", params: { uri: "file:///etc/passwd", diagnostics: [{ range: range(0, 0, 1), message: "outside" }] } });
      send({ method: "textDocument/publishDiagnostics", params: "what" });
    }
  }
  if (id === undefined || !method || ["hang", "deaf"].includes(mode)) return;
  if (method === "textDocument/completion") {
    return send({ id, result: [
      { label: "fine", kind: 999 }, 7, { label: 3 },
      { label: "far", textEdit: { range: range(5, 0, 1), newText: "x" } },
      { label: "half", additionalTextEdits: [{ range: range(0, 0, 0), newText: "ok" }, { newText: "no range" }] },
      { label: "snip", insertText: "snip($1)", insertTextFormat: 2 },
      ...Array.from({ length: 3_000 }, (_, i) => ({ label: `item${i}` })),
    ] });
  }
  if (method === "textDocument/hover") {
    return send({ id, result: { contents: [{ language: "ts", value: "a ``` b" }, "[here](file:///etc/passwd) [there](https://example.com)", "z".repeat(90_000)], range: "no" } });
  }
  if (method === "textDocument/references") return send({ id, error: { code: -32603, message: "panic at /home/me/secret" } });
  send({ id, result: { nothing: true } });
}

process.stdin.on("data", (chunk) => {
  input = Buffer.concat([input, chunk]);
  for (;;) {
    const head = input.indexOf("\r\n\r\n");
    if (head < 0) return;
    const length = Number(/content-length: (\d+)/i.exec(input.subarray(0, head).toString())[1]);
    if (input.length < head + 4 + length) return;
    const body = input.subarray(head + 4, head + 4 + length).toString();
    input = input.subarray(head + 4 + length);
    receive(JSON.parse(body));
  }
});
