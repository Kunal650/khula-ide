/** "khula run" in a real terminal and without one, against the built core and the scripted model. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { spawn as spawnInTerminal } from "node-pty";
import { BROKEN, FIXED, startModel } from "./model-server.mjs";

const WINDOWS = process.platform === "win32";

/** The program and its first arguments: the launcher of a packaged app, or the build. */
function program(root) {
  const app = process.env.KHULA_APP && path.resolve(process.env.KHULA_APP);
  if (!app) return [process.execPath, path.join(root, "dist/core/cli.js")];
  const resources = process.platform === "darwin" ? path.join(app, "../../Resources") : path.join(app, "../resources");
  return WINDOWS ? ["cmd.exe", "/d", "/c", path.join(resources, "bin/khula.cmd")] : [path.join(resources, "bin/khula")];
}

export async function runTerminal(root) {
  const dir = await mkdtemp(path.join(tmpdir(), "khula-e2e-terminal-"));
  const [command, ...first] = program(root);

  async function setUp(name, trusted) {
    const [project, data] = [path.join(dir, name, "basket"), path.join(dir, name, "data")];
    await Promise.all([mkdir(project, { recursive: true }), mkdir(data, { recursive: true })]);
    const file = path.join(project, "basket.mjs");
    await writeFile(file, `${BROKEN}\n`);
    await writeFile(path.join(project, "basket.test.mjs"),
      'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { total } from "./basket.mjs";\ntest("counts quantities", () => assert.equal(total([{ price: 2, quantity: 3 }]), 6));\n');
    const model = await startModel();
    await writeFile(path.join(data, "settings.json"), JSON.stringify({ model: { provider: "openai-compatible", model: "scripted", baseUrl: model.baseUrl } }));
    if (trusted) await writeFile(path.join(data, "projects.json"), JSON.stringify({ [await real(project)]: { trusted: true, rules: { allow: ["node --test"], deny: [] }, hooks: [] } }));
    const env = { ...process.env, KHULA_DATA_DIR: data, NO_COLOR: "1" };
    delete env.NODE_TEST_CONTEXT;
    return { project, file, model, env };
  }

  // In a terminal: each question is answered by hand.
  {
    const { project, file, model, env } = await setUp("asked", false);
    const terminal = spawnInTerminal(command, [...first, "run", "The basket total is wrong. Fix it."], { cwd: project, env, cols: 400, rows: 60 });
    let output = "";
    let code = null;
    terminal.onData((data) => { output += data; });
    terminal.onExit(({ exitCode }) => { code = exitCode; });
    let read = 0;
    const answer = async (question, line) => {
      const end = Date.now() + 60_000;
      const seen = () => stripVTControlCharacters(output.slice(read));
      while (!(question.test(seen()) && /sent to the agent\.\)\s*\?/.test(seen().slice(seen().search(question))))) {
        assert.ok(Date.now() < end && code === null, `No question like ${question} (exit code ${code}):\n${stripVTControlCharacters(output)}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await new Promise((resolve) => setTimeout(resolve, 600));
      read = output.length;
      terminal.write(`${line}\r`);
    };
    await answer(/Trust this folder\?/, "y");
    await answer(/Run this command\?\s+node --test/, "a");
    assert.equal(await readFile(file, "utf8"), `${BROKEN}\n`);
    await answer(/Change this file\? basket\.mjs/, "y");
    const end = Date.now() + 60_000;
    while (code === null) {
      assert.ok(Date.now() < end, `It did not end:\n${stripVTControlCharacters(output)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(code, 0, stripVTControlCharacters(output));
    assert.match(output, /Fixed: the total now counts quantities/);
    assert.equal(await readFile(file, "utf8"), `${FIXED}\n`);
    assert.match(await readFile(path.join(env.KHULA_DATA_DIR, "projects.json"), "utf8"), /"allow": \[\s*"node --test"/);
    model.close();
  }

  // In a terminal, but with a file as input: the file is not a person either.
  {
    const { project, file, model, env } = await setUp("file", false);
    const [input, script] = [path.join(dir, "file", "yes.txt"), path.join(dir, "file", WINDOWS ? "run.cmd" : "run.sh")];
    await writeFile(input, "y\n".repeat(20));
    const line = `${[command, ...first].map((part) => `"${part}"`).join(" ")} run "Fix it" < "${input}"`;
    await writeFile(script, WINDOWS ? `@${line}\r\n@exit %errorlevel%\r\n` : `${line}\n`);
    const terminal = spawnInTerminal(WINDOWS ? "cmd.exe" : "sh", WINDOWS ? ["/d", "/c", script] : [script], { cwd: project, env, cols: 400, rows: 60 });
    let output = "";
    terminal.onData((data) => { output += data; });
    const code = await Promise.race([
      new Promise((resolve) => terminal.onExit(({ exitCode }) => resolve(exitCode))),
      new Promise((resolve) => setTimeout(resolve, 60_000, "still running")),
    ]);
    assert.equal(code, 3, stripVTControlCharacters(output));
    assert.equal(await readFile(file, "utf8"), `${BROKEN}\n`);
    model.close();
  }

  // In a pipe: what needs a yes is denied, and what the rules and the mode allow is done.
  for (const [name, trusted, mode, expected, code] of [["denied", false, "ask", BROKEN, 3], ["rules", true, "auto-edit", FIXED, 0]]) {
    const { project, file, model, env } = await setUp(name, trusted);
    const result = await new Promise((resolve) => {
      const child = execFile(command, [...first, "run", "--mode", mode, "--folder", project, "Fix it"], { env, cwd: dir, timeout: 90_000 },
        (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
      child.stdin.end("y\ny\ny\n"); // Not a person.
    });
    assert.equal(result.code, code, JSON.stringify(result, null, 2));
    assert.match(result.stdout, /^I will run the tests/);
    assert.equal(await readFile(file, "utf8"), `${expected}\n`);
    const outputs = JSON.stringify(model.requests.at(-1).messages);
    if (trusted) assert.match(outputs, /pass 1/);
    else assert.match(outputs, /not marked this project as trusted/);
    model.close();
  }
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

const real = async (folder) => (await import("node:fs/promises")).realpath(folder);
