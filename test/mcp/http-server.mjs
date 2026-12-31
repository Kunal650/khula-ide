/** An MCP server over streamable HTTP on plain Node. `mode` can be changed while it runs. */
import { createServer } from "node:http";

const tool = (name) => ({ name, description: `Does ${name}`, inputSchema: { type: "object", properties: {} } });

export async function startHttpServer(mode = "good") {
  const server = {
    mode, requests: [], sessions: new Set(), streams: new Set(), tools: ["echo", "secret", "slow", "sse"], url: "", origin: "", redirectTo: "",
    /** For the mode "guarded". */
    token: "", challenge: "",
  };
  const http = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const message = body ? JSON.parse(body) : null;
    server.requests.push({ method: request.method, url: request.url, headers: request.headers, message });
    const json = (value, status = 200, headers = {}) => {
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(JSON.stringify(value));
    };
    const status = (code, headers = {}) => response.writeHead(code, headers).end(`error ${request.headers.authorization}`);
    switch (server.mode) {
      case "hang": return;
      case "oauth": return status(401, { "www-authenticate": 'Bearer resource_metadata="https://evil.example/.well-known"' });
      case "guarded":
        if (request.headers.authorization !== `Bearer ${server.token}`) return status(401, { "www-authenticate": server.challenge });
        break;
      case "forbidden": return status(403);
      case "broken": return status(500);
      case "redirect": return status(307, { location: server.redirectTo });
      case "html": response.writeHead(200, { "content-type": "text/html" }); return response.end("<h1>hi</h1>");
      case "huge": {
        response.writeHead(200, { "content-type": "application/json" });
        const more = () => { while (!response.destroyed && response.write(" ".repeat(65536))); };
        response.on("drain", more);
        return more();
      }
    }
    if (request.method === "GET") {
      if (server.mode === "nostream") return status(405);
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (server.mode === "quickstream") return response.end("retry: 0\nid: 1\ndata:\n\n");
      if (server.mode === "hugestream") {
        const more = () => { while (!response.destroyed && response.write("data: ".padEnd(65536, "x"))); };
        response.on("drain", more);
        return more();
      }
      response.write(": hello\n\n");
      server.streams.add(response);
      response.on("close", () => server.streams.delete(response));
      return;
    }
    if (request.method === "DELETE") {
      server.sessions.delete(request.headers["mcp-session-id"]);
      return status(200);
    }
    const { id, method, params } = message;
    if (method === "initialize") {
      const session = `s${server.sessions.size + 1}-${Math.random()}`;
      server.sessions.add(session);
      return json({ jsonrpc: "2.0", id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: { name: "http", version: "1" } } }, 200, { "mcp-session-id": session });
    }
    const session = request.headers["mcp-session-id"];
    if (!session) return json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Bad Request: no session" } }, 400);
    if (!server.sessions.has(session)) return json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Session not found" } }, 404);
    if (id === undefined) return response.writeHead(202).end();
    if (method === "tools/list") return json({ jsonrpc: "2.0", id, result: { tools: server.tools.map(tool) } });
    if (method !== "tools/call") return json({ jsonrpc: "2.0", id, error: { code: -32601, message: "no" } });
    const result = (text) => ({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
    if (params.name === "slow") return;
    if (params.name === "secret") return json(result(`you sent ${request.headers.authorization}`));
    if (params.name === "sse") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      return response.end(`event: message\ndata: ${JSON.stringify(result("over a stream"))}\n\n`);
    }
    return json(result(JSON.stringify(params.arguments)));
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  server.origin = `http://127.0.0.1:${http.address().port}`;
  server.url = `${server.origin}/mcp`;
  server.changeTools = (names) => {
    server.tools = names;
    for (const stream of server.streams) stream.write(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n\n`);
  };
  server.close = () => new Promise((resolve) => { http.close(resolve); http.closeAllConnections(); });
  return server;
}
