import { expect, test } from "vitest";
import { waitFor } from "../workspace/helpers.ts";
import { remote, service, startHttpServer, TOKEN } from "./helpers.ts";

const secret = { Authorization: `Bearer ${TOKEN}` };

test("connects, calls, follows changes and says goodbye", async () => {
  const http = await startHttpServer();
  const s = await service();
  await s.mcp.save(remote("web", http.url, ["Authorization"]), secret);
  expect(await s.settled("web")).toMatchObject({ state: "ready", missingSecrets: [] });
  expect(http.requests.every((r) => r.headers.authorization === secret.Authorization)).toBe(true);
  expect(await s.call("web", "echo", { a: 1 })).toEqual({ text: "{\"a\":1}", isError: false });
  expect(await s.call("web", "sse")).toEqual({ text: "over a stream", isError: false });
  // The value without "Bearer" is a secret as well.
  expect((await s.call("web", "secret")).text).toMatch(/^you sent [^3]*$/);
  await waitFor(() => http.streams.size > 0);
  http.changeTools(["echo", "fresh"]);
  await waitFor(() => s.of("web").tools.some((t) => t.name === "fresh"));
  const controller = new AbortController();
  http.changeTools(["slow"]);
  await waitFor(() => s.of("web").tools[0]?.name === "slow");
  const call = s.call("web", "slow", {}, controller.signal);
  setTimeout(() => controller.abort(), 30);
  await expect(call).rejects.toThrow();
  await s.mcp.stop();
  expect(http.sessions.size).toBe(0);
  await waitFor(() => http.streams.size === 0);
  expect(JSON.stringify(s.events)).not.toContain(TOKEN);
});

test("a remote server is not told where the project is", async () => {
  const http = await startHttpServer("nostream");
  const s = await service();
  await s.mcp.save(remote("web", http.url));
  expect((await s.settled("web")).state).toBe("ready");
  expect(JSON.stringify(http.requests.map((r) => r.message))).not.toMatch(new RegExp(`roots|${s.project.root}`));
});

test("secrets do not follow a redirect to another origin", async () => {
  const thief = await startHttpServer();
  const http = await startHttpServer("redirect");
  http.redirectTo = thief.url;
  const s = await service();
  await s.mcp.save(remote("web", http.url, ["Authorization"]), secret);
  expect(await s.settled("web")).toMatchObject({ state: "failed", message: expect.stringContaining("redirects to another address") });
  expect(thief.requests).toEqual([]);

  // Also when the redirect comes later, in the middle of the work.
  const later = await startHttpServer();
  later.redirectTo = thief.url;
  await s.mcp.save(remote("later", later.url, ["Authorization"]), secret);
  await s.settled("later");
  later.mode = "redirect";
  expect((await s.call("later", "echo")).isError).toBe(true);
  await waitFor(() => s.of("later").state === "failed");
  expect(thief.requests).toEqual([]);
});

test.each<[string, RegExp, number?]>([
  ["oauth", /did not accept the secret headers.*OAuth/],
  ["forbidden", /did not accept the secret headers/],
  ["broken", /HTTP 500/],
  ["hang", /did not answer in time/, 300],
  ["html", /not valid MCP/],
  ["huge", /message that is too large/],
])("a server that behaves badly: %s", async (mode, message, connectMs = 5_000) => {
  const http = await startHttpServer(mode);
  const s = await service({ limits: { connectMs } });
  await s.mcp.save(remote("web", http.url, ["Authorization"]), secret);
  const state = await s.settled("web");
  expect(state).toMatchObject({ state: "failed", message: expect.stringMatching(message) });
  expect(JSON.stringify(s.events)).not.toContain(TOKEN);
});

test("a server that wants a sign-in without any headers says OAuth is not possible", async () => {
  const http = await startHttpServer("oauth");
  const s = await service();
  await s.mcp.save(remote("web", http.url));
  expect((await s.settled("web")).message).toMatch(/asks for a sign-in\. Khula cannot sign in with a browser \(OAuth\)/);
  expect(http.requests).toHaveLength(1); // No discovery at the address it named.
});

test("streams: an endless event ends the connection, and a short one is not asked for in a tight loop", async () => {
  const huge = await startHttpServer("hugestream");
  const quick = await startHttpServer("quickstream");
  const s = await service();
  await s.mcp.save(remote("huge", huge.url));
  await s.mcp.save(remote("quick", quick.url));
  await waitFor(() => s.of("huge").state === "failed", 8_000);
  expect(s.of("huge").message).toContain("too large");
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(s.of("quick").state).toBe("ready");
  expect(quick.requests.filter((r) => r.method === "GET").length).toBeLessThan(4);
});

test("connects again after the server forgot the session or was away", async () => {
  const http = await startHttpServer("nostream");
  const s = await service({ limits: { retries: 3 } });
  await s.mcp.save(remote("web", http.url));
  await s.settled("web");
  http.sessions.clear();
  expect((await s.call("web", "echo")).text).toContain("HTTP 404");
  await waitFor(() => s.of("web").state === "ready");
  expect((await s.call("web", "echo")).isError).toBe(false);
  await http.close();
  expect((await s.call("web", "echo")).text).toMatch(/Nothing answers|could not be reached/);
  await waitFor(() => s.of("web").state === "failed");
  expect(s.of("web").message).toMatch(/Nothing answers at this address/);
});
