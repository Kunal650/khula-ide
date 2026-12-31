/** The least of an OAuth 2.1 server: metadata, registration, a sign-in page that says yes, and tokens. */
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

const random = () => randomBytes(24).toString("base64url");

/** `mcp`: the server from http-server.mjs that it guards. */
export async function startOAuthServer(mcp) {
  const server = { origin: "", requests: [], clients: new Map(), codes: new Map(), refresh: "", registers: true, refuses: false, iss: null, close: null };
  const issue = () => {
    mcp.token = `access-${random()}`;
    server.refresh = `refresh-${random()}`;
    return { access_token: mcp.token, refresh_token: server.refresh, token_type: "Bearer", expires_in: 3600 };
  };
  const http = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const url = new URL(request.url, server.origin);
    server.requests.push({ method: request.method, path: url.pathname, headers: request.headers, body });
    const json = (value, status = 200) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
    switch (url.pathname) {
      case "/resource": return json({ resource: mcp.url, authorization_servers: [server.origin], scopes_supported: ["tools"] });
      case "/.well-known/oauth-authorization-server": return json({
        issuer: server.origin, authorization_endpoint: `${server.origin}/authorize`, token_endpoint: `${server.origin}/token`,
        ...(server.registers && { registration_endpoint: `${server.origin}/register` }),
        response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], authorization_response_iss_parameter_supported: true,
      });
      case "/register": {
        const client = { ...JSON.parse(body), client_id: random() };
        server.clients.set(client.client_id, client);
        return json(client, 201);
      }
      case "/authorize": {
        const query = Object.fromEntries(url.searchParams);
        const back = new URL(query.redirect_uri);
        if (!server.clients.get(query.client_id)?.redirect_uris.includes(query.redirect_uri) || query.code_challenge_method !== "S256") return json({ error: "invalid_request" }, 400);
        back.searchParams.set("state", query.state);
        back.searchParams.set("iss", server.iss ?? server.origin);
        if (server.refuses) back.searchParams.set("error", "access_denied");
        else {
          const code = random();
          server.codes.set(code, query);
          back.searchParams.set("code", code);
        }
        response.writeHead(302, { location: back.href });
        return response.end();
      }
      case "/token": {
        const form = Object.fromEntries(new URLSearchParams(body));
        if (form.grant_type === "refresh_token") {
          return form.refresh_token === server.refresh ? json(issue()) : json({ error: "invalid_grant" }, 400);
        }
        const asked = server.codes.get(form.code);
        server.codes.delete(form.code);
        const proof = createHash("sha256").update(form.code_verifier ?? "").digest("base64url");
        return asked && asked.code_challenge === proof && asked.redirect_uri === form.redirect_uri ? json(issue()) : json({ error: "invalid_grant" }, 400);
      }
      default: return json({}, 404);
    }
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  server.origin = `http://127.0.0.1:${http.address().port}`;
  mcp.mode = "guarded";
  mcp.token = "nobody has it yet";
  mcp.challenge = `Bearer resource_metadata="${server.origin}/resource"`;
  server.close = () => new Promise((resolve) => { http.close(resolve); http.closeAllConnections(); });
  return server;
}
