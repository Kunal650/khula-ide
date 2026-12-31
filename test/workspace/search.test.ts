import path from "node:path";
import { symlinkSync } from "node:fs";
import { expect, onTestFinished, test } from "vitest";
import { ProjectFiles } from "../../src/core/workspace/files.ts";
import { fuzzyRank } from "../../src/core/workspace/fuzzy.ts";
import { isSecretFile } from "../../src/core/workspace/secret-files.ts";
import { put, tempDir } from "./helpers.ts";

function open(files: Record<string, string>) {
  const root = tempDir(files);
  const ws = new ProjectFiles(root);
  onTestFinished(() => ws.close());
  return { root, ws };
}

test("finds text with positions, literally by default", async () => {
  const { ws } = open({ "a.ts": "x\r\nfoo(1) Foo(2)\n", "b.ts": "foo.\n" });
  const found = await ws.searchText({ query: "foo(" });
  expect(found).toEqual({
    truncated: false,
    matches: [
      { path: "a.ts", line: 2, column: 1, text: "foo(1) Foo(2)" },
      { path: "a.ts", line: 2, column: 8, text: "foo(1) Foo(2)" },
    ],
  });
  expect((await ws.searchText({ query: "foo", caseSensitive: true })).matches).toHaveLength(2);
  expect((await ws.searchText({ query: "^f.o\\.$", regex: true })).matches).toMatchObject([{ path: "b.ts" }]);
  expect((await ws.searchText({ query: "x*", regex: true })).matches.length).toBeLessThan(40); // Empty matches end.
  expect((await ws.searchText({ query: "" })).matches).toEqual([]);
});

test("honours .gitignore, nested too, and skips what is no project text", async () => {
  const { root, ws } = open({
    ".gitignore": "*.log\n/dist/\nsecret/\n",
    "keep.txt": "needle", "x.log": "needle", "dist/a.js": "needle", "sub/dist/a.js": "needle",
    "sub/.gitignore": "!important.log\nlocal.txt\n/only-here\n",
    "sub/important.log": "needle", "sub/other.log": "needle", "sub/local.txt": "needle", "sub/only-here": "needle",
    "sub/deep/only-here": "needle", "local.txt": "needle", "secret/a": "needle",
    "node_modules/m/i.js": "needle", "sub/node_modules/m/i.js": "needle", ".git/x": "needle",
    ".git/info/exclude": "excluded.txt\n", "excluded.txt": "needle",
  });
  put(root, "bin", new Uint8Array([...Buffer.from("needle"), 0]));
  symlinkSync(tempDir({ "o.txt": "needle" }), path.join(root, "link"));
  const paths = (await ws.searchText({ query: "needle" })).matches.map((m) => m.path);
  expect(paths.sort()).toEqual(["keep.txt", "local.txt", "sub/deep/only-here", "sub/dist/a.js", "sub/important.log"]);
  const files = await ws.searchFiles("");
  expect(files).toContain("bin");
  expect(files).not.toContain("x.log");
});

test("stops at the limit", async () => {
  const { ws } = open({ "a.txt": "hit\n".repeat(50) });
  const found = await ws.searchText({ query: "hit", limit: 10 });
  expect(found.matches).toHaveLength(10);
  expect(found.truncated).toBe(true);
});

test("an invalid pattern is a bad request", async () => {
  const { ws } = open({});
  await expect(ws.searchText({ query: "(", regex: true })).rejects.toMatchObject({ code: "bad-request" });
});

test("a pattern that backtracks for ever is stopped, and the core stays responsive", async () => {
  const { ws } = open({ "a.txt": `${"a".repeat(60)}!`, "b.txt": "fine" });
  let ticks = 0;
  const timer = setInterval(() => ticks++, 20);
  const evil = ws.searchText({ query: "^(a+)+$", regex: true });
  const next = ws.searchText({ query: "fine" });
  expect(await ws.searchFiles("b")).toEqual(["b.txt"]); // Not held up by it.
  await expect(evil).rejects.toMatchObject({ code: "bad-request", message: expect.stringMatching(/too long/) });
  clearInterval(timer);
  expect(ticks).toBeGreaterThan(50);
  expect((await next).matches).toHaveLength(1);
}, 12_000);

test("file search sees new files at once", async () => {
  const { ws } = open({ "src/app.ts": "" });
  expect(await ws.searchFiles("new")).toEqual([]);
  await ws.create("src/new.ts", "file");
  expect(await ws.searchFiles("new")).toEqual(["src/new.ts"]);
});

test("ranks names over folders and starts over middles", () => {
  const paths = ["app/lib/other.ts", "src/mapper.ts", "src/app.ts", "docs/a-p-p.md"];
  expect(fuzzyRank("app", paths, 10)[0]).toBe("src/app.ts");
  expect(fuzzyRank("srcapp", paths, 10)[0]).toBe("src/app.ts");
  expect(fuzzyRank("LIB/OTH", paths, 10)).toEqual(["app/lib/other.ts"]);
  expect(fuzzyRank("zzz", paths, 10)).toEqual([]);
});

test("knows the files that usually hold secrets, however the name is written", () => {
  const secret = [
    ".env", "a/.ENV", ".env.local", ".env-prod", "prod.env", ".env.", ".env ", ".env::$DATA", "\uff0eenv", ".e\u200bnv", "a\\.env",
    "id_rsa", "deploy.pem", "SERVER.KEY", "cert.p12", ".npmrc", ".netrc", "credentials", "credentials.json", "db-secrets.yaml",
    "client_secret_123.json", "service-account.json", "terraform.tfstate", "prod.tfvars", ".aws/config", "/home/me/.ssh/config",
    ".git/config", ".docker/config.json",
  ];
  const open = [
    ".env.example", ".env.sample", "example.env", "src/env.ts", "id_rsa.pub", ".ssh/id_rsa.pub", "src/secrets.ts", "keyboard.ts",
    "docs/credentials.md", ".docker/nginx.conf", "config", "package.json", "monkey", "src/environment.ts",
  ];
  expect(secret.filter((name) => !isSecretFile(name))).toEqual([]);
  expect(open.filter(isSecretFile)).toEqual([]);
});

test("can leave out files that hold secrets, before the limit counts", async () => {
  const { ws } = open({ ".env": "needle\n".repeat(20), "sub/.env.local": "needle", "z.ts": "needle" });
  const found = await ws.searchText({ query: "needle", limit: 5, skipSecrets: true });
  expect(found).toMatchObject({ truncated: false, skipped: 2, matches: [{ path: "z.ts" }] });
  expect((await ws.searchText({ query: "needle", limit: 5 })).matches[0]?.path).toBe(".env"); // The person's own search.
});
