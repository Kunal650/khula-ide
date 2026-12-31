import { onTestFinished, expect, test } from "vitest";
import { signInFetch } from "../../src/core/mcp/oauth.ts";
import type { StoredKeys } from "../../src/core/secrets.ts";
import { waitFor } from "../workspace/helpers.ts";
import { remote, service, startHttpServer } from "./helpers.ts";
import { startOAuthServer } from "./oauth-server.mjs";

async function guarded(options: Parameters<typeof service>[0] = {}) {
  const http = await startHttpServer();
  const oauth = await startOAuthServer(http);
  onTestFinished(() => oauth.close());
  const s = await service(options);
  await s.mcp.save(remote("web", http.url, ["X-Extra"]), { "X-Extra": "extra-secret-value" });
  return { http, oauth, s };
}
/** The browser: opens the page and goes where it leads. */
const visit = async (url: string) => (await fetch(url)).text();

test("signs in, calls a tool, renews the token, and signs out", async () => {
  const saved: StoredKeys = {};
  const { http, oauth, s } = await guarded({ persist: async (id, value) => { if (value) saved[id] = value; else delete saved[id]; return true; } });
  expect(await s.settled("web")).toMatchObject({ state: "failed", signIn: "needed", message: expect.stringContaining("asks for a sign-in") });
  // Nothing goes to the sign-in server before the person wants it.
  expect(oauth.requests).toEqual([]);

  const { url, host } = await s.mcp.signIn("web");
  expect(host).toBe(new URL(oauth.origin).host);
  expect(Object.fromEntries(new URL(url).searchParams)).toMatchObject({ code_challenge_method: "S256", resource: http.url, scope: "tools", state: expect.stringMatching(/^[\w-]{43}$/) });
  expect(await visit(url)).toContain("You can close this page");
  await waitFor(() => s.of("web").state === "ready");
  expect(s.of("web").signIn).toBe("active");
  const first = http.token;
  // What a tool says cannot carry the token out, and the secret header stays with its server.
  expect((await s.call("web", "secret")).text).toBe("you sent Bearer [key removed]");
  expect(JSON.stringify(oauth.requests)).not.toContain("extra-secret-value");
  expect(JSON.stringify([s.events, s.mcp.list()])).not.toContain(first);
  expect(Object.keys(saved).filter((id) => id.endsWith("::oauth"))).toHaveLength(1);

  // The token ends: it is renewed once, however many calls notice it.
  http.token = "another";
  const answers = await Promise.all([s.call("web", "echo"), s.call("web", "echo"), s.call("web", "echo")]);
  expect(answers.every(({ isError }) => !isError)).toBe(true);
  expect(oauth.requests.filter(({ body }) => body.includes("grant_type=refresh_token"))).toHaveLength(1);
  expect(JSON.stringify(saved)).toContain(oauth.refresh);
  expect(JSON.stringify(saved)).not.toContain(first);

  // Still there after a restart, and only for this address.
  const again = await service({ dataDir: s.dataDir, stored: { ...saved } });
  await again.mcp.sync();
  expect((await again.settled("web")).state).toBe("ready");
  await again.mcp.save(remote("web", `${http.origin}/other`));
  expect(again.of("web").signIn).not.toBe("active");
  expect((await again.settled("web")).state).toBe("failed");

  await s.mcp.signOut("web");
  expect((await s.settled("web")).signIn).toBe("needed");
  expect(Object.keys(saved).filter((id) => id.endsWith("::oauth"))).toEqual([]);
});

test("a sign-in that is no longer accepted asks for a new one, and starts none by itself", async () => {
  const { http, oauth, s } = await guarded();
  await s.settled("web");
  await visit((await s.mcp.signIn("web")).url);
  await waitFor(() => s.of("web").state === "ready");
  http.token = oauth.refresh = "changed";
  const before = oauth.requests.length;
  expect((await s.call("web", "echo")).isError).toBe(true);
  await waitFor(() => s.of("web").state === "failed");
  expect(s.of("web")).toMatchObject({ signIn: "needed", message: expect.stringContaining("Sign in again") });
  expect(oauth.requests.slice(before).map(({ path }) => path)).not.toContain("/register");
  await visit((await s.mcp.signIn("web")).url);
  await waitFor(() => s.of("web").state === "ready");
});

test("only the answer to Khula's own question counts", async () => {
  const { oauth, s } = await guarded();
  await s.settled("web");
  const { url } = await s.mcp.signIn("web");
  const back = new URL(url).searchParams.get("redirect_uri")!;
  const state = new URL(url).searchParams.get("state")!;
  expect(back).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  for (const query of ["", "?code=stolen", "?code=stolen&state=wrong", "?error=access_denied&state=wrong", `?state=${state.slice(1)}&code=x`]) {
    expect((await fetch(back + query)).status).toBe(400);
  }
  expect((await fetch(back.replace("/callback", "/other") + `?state=${state}&code=x`)).status).toBe(404);
  expect((await fetch(`${back}?state=${state}&code=x`, { method: "POST" })).status).toBe(404);
  expect(oauth.requests.some(({ path }) => path === "/token")).toBe(false);
  // The real one still works after all that.
  await visit(url);
  await waitFor(() => s.of("web").state === "ready");
  await expect(fetch(back)).rejects.toThrow();
});

test("a refusal, another issuer, and a server without registration are explained", async () => {
  const { oauth, s } = await guarded();
  await s.settled("web");
  oauth.refuses = true;
  await visit((await s.mcp.signIn("web")).url);
  await waitFor(() => s.of("web").message?.includes("refused or cancelled"));
  expect(s.of("web").signIn).toBe("needed");
  oauth.refuses = false;
  oauth.iss = "https://other.example";
  await visit((await s.mcp.signIn("web")).url);
  await waitFor(() => s.of("web").message?.includes("did not work"));
  expect(oauth.requests.some(({ path }) => path === "/token")).toBe(false);
  oauth.registers = false;
  await expect(s.mcp.signIn("web")).rejects.toThrow(/only knows apps that its owner has registered/);
});

test("removing the server ends the wait, and a server with a token of its own needs no sign-in", async () => {
  const { http, s } = await guarded();
  await s.settled("web");
  const { url } = await s.mcp.signIn("web");
  await s.mcp.remove("web");
  await waitFor(() => fetch(new URL(url).searchParams.get("redirect_uri")!).then(() => false, () => true));
  await s.mcp.save(remote("own", http.url, ["authorization"]), { authorization: "Bearer my-own-token" });
  expect((await s.settled("own")).signIn).toBeUndefined();
  await expect(s.mcp.signIn("own")).rejects.toThrow(/does not ask/);
});

test("a server on the internet cannot send Khula into the local network", async () => {
  const local = await startHttpServer();
  const get = signInFetch(new URL("https://mcp.example.com/mcp"));
  for (const url of [local.url, local.url.replace("http:", "https:"), "https://localhost/x", "https://router/x", "https://192.168.1.1/", "https://[::1]/", "https://nas.local/", "https://2130706433/", "https://169.254.169.254/latest"]) {
    await expect(get(url), url).rejects.toThrow(/own network|without encryption/);
  }
  await expect(get("http://auth.example.com/")).rejects.toThrow(/without encryption/);
  await expect(get("file:///etc/passwd")).rejects.toThrow();
  // A public name that leads to this computer.
  await expect(signInFetch(new URL("https://mcp.example.com"), () => false)("https://registry.npmjs.org/")).rejects.toThrow(/own network|ENOTFOUND|EAI_AGAIN/);
  expect(local.requests).toEqual([]);
  // A server of this computer may use its neighbours.
  expect((await signInFetch(new URL("http://localhost:1/mcp"))(local.url, { method: "DELETE" })).status).toBe(200);
});
