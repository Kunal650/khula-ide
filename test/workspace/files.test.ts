import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { makeParents, ProjectFiles } from "../../src/core/workspace/files.ts";
import { put, tempDir } from "./helpers.ts";

function open(files: Record<string, string> = {}, forbidden: string[] = []) {
  const root = tempDir(files);
  const ws = new ProjectFiles(root, { forbidden: forbidden.map((dir) => path.join(root, dir)) });
  onTestFinished(() => ws.close());
  return { root, ws };
}

test("paths that leave the project are refused by every method", async () => {
  const outside = tempDir({ "secret.txt": "secret" });
  const { ws } = open({ "a.txt": "a" });
  for (const bad of ["../x", "a/../../x", "..", "/etc/passwd", path.join(outside, "secret.txt")]) {
    const refused = { code: "outside-project" };
    await expect(ws.read(bad)).rejects.toMatchObject(refused);
    await expect(ws.write(bad, "x")).rejects.toMatchObject(refused);
    await expect(ws.list(bad)).rejects.toMatchObject(refused);
    await expect(ws.create(bad, "file")).rejects.toMatchObject(refused);
    await expect(ws.delete(bad)).rejects.toMatchObject(refused);
    await expect(ws.rename("a.txt", bad)).rejects.toMatchObject(refused);
    await expect(ws.rename(bad, "b.txt")).rejects.toMatchObject(refused);
    await expect(ws.exists(bad)).rejects.toMatchObject(refused);
    await expect(ws.resolve(bad)).rejects.toMatchObject(refused);
  }
  await expect(ws.read("a\0.txt")).rejects.toMatchObject({ code: "bad-request" });
  expect(await ws.resolve("./x/../a.txt")).toMatchObject({ relative: "a.txt" });
  // A name that only starts like "..".
  expect((await ws.write("..config", "x")).path).toBe("..config");
});

test("the root of a drive counts as an existing folder", async () => {
  // Windows refuses mkdir for "D:\\", which stopped every new file there.
  await makeParents(path.join(path.parse(process.cwd()).root, "new"));
  const { root } = open();
  await makeParents(path.join(root, "a", "b", "file"));
  expect(statSync(path.join(root, "a", "b")).isDirectory()).toBe(true);
});

test("links cannot be used to leave the project", async () => {
  const outside = tempDir({ "secret.txt": "secret" });
  const { root, ws } = open({ "src/a.txt": "a" });
  symlinkSync(outside, path.join(root, "out"));
  symlinkSync(path.join(outside, "secret.txt"), path.join(root, "file"));
  symlinkSync(path.join(outside, "missing.txt"), path.join(root, "dangling"));
  symlinkSync(path.join(root, "src"), path.join(root, "in"));

  const refused = { code: "outside-project" };
  await expect(ws.read("out/secret.txt")).rejects.toMatchObject(refused);
  await expect(ws.read("file")).rejects.toMatchObject(refused);
  await expect(ws.write("file", "x")).rejects.toMatchObject(refused);
  await expect(ws.write("dangling", "x")).rejects.toMatchObject(refused);
  await expect(ws.write("out/new/deep.txt", "x")).rejects.toMatchObject(refused);
  await expect(ws.create("out/new", "dir")).rejects.toMatchObject(refused);
  await expect(ws.delete("out/secret.txt")).rejects.toMatchObject(refused);
  await expect(ws.rename("src/a.txt", "out/a.txt")).rejects.toMatchObject(refused);
  expect(readdirSync(outside)).toEqual(["secret.txt"]);

  // Links that stay inside work, and saving keeps them.
  expect((await ws.read("in/a.txt")).content).toBe("a");
  symlinkSync("src/a.txt", path.join(root, "alias"));
  await ws.write("alias", "b");
  expect(lstatSync(path.join(root, "alias")).isSymbolicLink()).toBe(true);
  expect(readFileSync(path.join(root, "src/a.txt"), "utf8")).toBe("b");

  // Deleting a link leaves its target alone.
  await ws.delete("out");
  expect(existsSync(path.join(outside, "secret.txt"))).toBe(true);
});

test("saving detects a file that changed or vanished on disk", async () => {
  const { root, ws } = open({ "a.txt": "one" });
  const first = await ws.read("a.txt");
  const second = await ws.write("a.txt", "two", first.version);
  expect((await ws.read("a.txt")).version).toBe(second.version);
  await expect(ws.write("a.txt", "three", first.version)).rejects.toMatchObject({ code: "conflict" });
  writeFileSync(path.join(root, "a.txt"), "outside edit");
  await expect(ws.write("a.txt", "three", second.version)).rejects.toMatchObject({ code: "conflict" });
  await ws.delete("a.txt");
  await expect(ws.write("a.txt", "three", second.version)).rejects.toMatchObject({ code: "conflict" });
  expect(existsSync(path.join(root, "a.txt"))).toBe(false);
});

test("of two saves from the same version, one wins and one conflicts", async () => {
  const { ws } = open({ "a.txt": "base" });
  const { version } = await ws.read("a.txt");
  const results = await Promise.allSettled([ws.write("a.txt", "x", version), ws.write("a.txt", "y", version)]);
  expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
});

test("content and mode survive a save", async () => {
  const { root, ws } = open({ "run.sh": "#!/bin/sh\n" });
  chmodSync(path.join(root, "run.sh"), 0o775);
  const text = "\uFEFFline\r\nné 🌱\r\n";
  await ws.write("run.sh", text);
  if (process.platform !== "win32") expect(statSync(path.join(root, "run.sh")).mode & 0o777).toBe(0o775);
  expect(readFileSync(path.join(root, "run.sh"))).toEqual(Buffer.from(text));
  expect((await ws.read("run.sh")).content).toBe(text);
  expect(readdirSync(root)).toEqual(["run.sh"]); // No temporary file is left.
});

test("unreadable content is refused with a reason", async () => {
  const { root, ws } = open({ "dir/a": "" });
  put(root, "bin", new Uint8Array([1, 0, 2]));
  put(root, "latin1", new Uint8Array([0x63, 0xe9]));
  put(root, "big", "x".repeat(5 * 1024 * 1024 + 1));
  await expect(ws.read("bin")).rejects.toThrow(/binary/);
  await expect(ws.read("latin1")).rejects.toThrow(/UTF-8/);
  await expect(ws.read("big")).rejects.toThrow(/5 MB/);
  await expect(ws.read("dir")).rejects.toThrow(/folder/);
  await expect(ws.read("nope")).rejects.toMatchObject({ code: "not-found" });
  await expect(ws.read("bin/x")).rejects.toMatchObject({ code: process.platform === "win32" ? "not-found" : "bad-request" });
  if (process.platform !== "win32") {
    execFileSync("mkfifo", [path.join(root, "pipe")]);
    await expect(ws.read("pipe")).rejects.toThrow(/regular file/); // And does not hang.
  }
});

test("list, create, rename and delete", async () => {
  const { root, ws } = open({ "b10.txt": "", "b9.txt": "", "z/a": "", ".git/config": "x" });
  await ws.create("new/deep/file.ts", "file");
  await ws.create("Adir", "dir");
  expect((await ws.list("")).map((e) => `${e.type}:${e.path}`)).toEqual(["dir:Adir", "dir:new", "dir:z", "file:b9.txt", "file:b10.txt"]);
  expect((await ws.list("new/deep"))[0]).toEqual({ name: "file.ts", path: "new/deep/file.ts", type: "file" });
  await expect(ws.create("b9.txt", "file")).rejects.toMatchObject({ code: "bad-request" });
  await expect(ws.rename("b9.txt", "b10.txt")).rejects.toThrow(/already exists/);
  await expect(ws.rename("new", "new/inner")).rejects.toMatchObject({ code: "bad-request" });
  expect(await ws.rename("new", "moved/here")).toEqual({ name: "here", path: "moved/here", type: "dir" });
  await ws.delete("moved");
  await expect(ws.delete("moved")).rejects.toMatchObject({ code: "not-found" });
  for (const same of ["", ".", "z/.."]) await expect(ws.delete(same)).rejects.toMatchObject({ code: "bad-request" });
  expect(existsSync(root)).toBe(true);
});

test(".git cannot be changed, so nothing can plant a hook", async () => {
  const { root, ws } = open({ ".git/config": "x", "sub/.git/config": "x" });
  symlinkSync(".git", path.join(root, "link"));
  const refused = { code: "outside-project" };
  for (const bad of [".git/hooks/pre-commit", ".GIT/config", "sub/.git/config", "link/config", "new/.git"]) {
    await expect(ws.write(bad, "x")).rejects.toMatchObject(refused);
    await expect(ws.create(bad, "file")).rejects.toMatchObject(refused);
    await expect(ws.delete(bad)).rejects.toMatchObject(refused);
  }
  await expect(ws.rename(".git", "x")).rejects.toMatchObject(refused);
});

test("Khula's own data is closed even when it is inside the project", async () => {
  const { root, ws } = open({ "home/khula/projects.json": "{}", "a.txt": "projects" }, ["home/khula"]);
  mkdirSync(path.join(root, "home/khula/sessions"));
  const refused = { code: "outside-project" };
  await expect(ws.read("home/khula/projects.json")).rejects.toMatchObject(refused);
  await expect(ws.write("home/khula/projects.json", "{}")).rejects.toMatchObject(refused);
  await expect(ws.rename("home", "elsewhere")).rejects.toMatchObject(refused);
  await expect(ws.delete("home")).rejects.toMatchObject(refused);
  expect(await ws.searchFiles("")).toEqual(["a.txt"]);
});
