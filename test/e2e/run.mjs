/**
 * The whole product, with only the model replaced: the built core and window
 * fix a real bug in a real folder.
 *   npm run test:e2e                      browser and desktop, side by side
 *   node test/e2e/run.mjs browser|desktop one of them
 * KHULA_APP=release/linux-unpacked/khula-ide tests a packaged app instead.
 * Desktop needs a display (xvfb-run on a server). KHULA_SHOTS keeps screenshots.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron, chromium } from "playwright-core";
import { BROKEN, FIXED, startModel } from "./model-server.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const shots = process.env.KHULA_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
/** Chromium refuses its own sandbox when run as root, as in many containers. */
const flags = process.getuid?.() === 0 ? ["--no-sandbox"] : [];
const SECRET = "sk-e2e-must-never-leave-the-core";

async function until(check, what, ms = 15_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    assert.ok(Date.now() < end, `Timed out waiting: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const launch = {
  async browser(project, env) {
    const core = spawn(process.execPath, [path.join(root, "dist/core/main.js"), project], { env, stdio: ["ignore", "pipe", "inherit"] });
    let output = "";
    core.stdout.on("data", (data) => (output += data));
    await until(() => /http:\S+/.test(output), "the core prints its address");
    const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "/usr/bin/google-chrome", args: flags });
    const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
    await page.goto(output.match(/http:\S+/)[0]);
    return { page, close: async () => { await browser.close(); core.kill(); } };
  },
  async desktop(project, env) {
    const app = await _electron.launch(process.env.KHULA_APP
      ? { executablePath: process.env.KHULA_APP, args: [...flags, project], env }
      : { args: [...flags, root, project], env });
    return { page: await app.firstWindow(), close: () => app.close() };
  },
};

async function run(target) {
  const dir = await mkdtemp(path.join(tmpdir(), `khula-e2e-${target}-`));
  const project = path.join(dir, "basket");
  const data = path.join(dir, "data");
  await Promise.all([mkdir(project), mkdir(data)]);
  const file = path.join(project, "basket.mjs");
  await writeFile(file, `${BROKEN}\n`);
  await writeFile(path.join(project, "basket.test.mjs"),
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { total } from "./basket.mjs";\ntest("counts quantities", () => assert.equal(total([{ price: 2, quantity: 3 }]), 6));\n');
  await writeFile(path.join(project, "AGENTS.md"), "Always be kind to baskets.\n");
  execFileSync("git", ["init", "-q"], { cwd: project });
  const model = await startModel();
  await writeFile(path.join(data, "settings.json"),
    JSON.stringify({ model: { provider: "openai-compatible", model: "scripted", baseUrl: model.baseUrl } }));

  const env = { ...process.env, KHULA_DATA_DIR: data, XDG_CONFIG_HOME: path.join(dir, "config"), ANTHROPIC_API_KEY: SECRET };
  delete env.NODE_TEST_CONTEXT;
  const app = await launch[target](project, env);
  const { page } = app;
  page.setDefaultTimeout(15_000);
  const problems = [];
  page.on("pageerror", (error) => problems.push(error.message));
  const shoot = (name) => shots && page.screenshot({ path: path.join(shots, `${target}-${name}.png`) });
  const card = (name) => page.getByRole("region", { name });
  try {
    await page.getByRole("button", { name: "Trust this folder" }).click();
    await page.getByLabel("Message to the agent").fill("The basket total is wrong. Fix it.");
    await page.keyboard.press("Enter");

    // Nothing runs or changes before the person says so.
    await card("Run this command?").getByText("node --test").first().waitFor();
    assert.equal(await readFile(file, "utf8"), `${BROKEN}\n`);
    await page.getByRole("log").getByText("Waiting for you").waitFor();
    await shoot("command");
    await card("Run this command?").getByRole("button", { name: /^Always allow/ }).click();

    await card("Change this file?").waitFor();
    assert.equal(await readFile(file, "utf8"), `${BROKEN}\n`);
    await shoot("edit");
    await card("Change this file?").getByRole("button", { name: /^Accept/ }).first().click();

    // The second test run is covered by "always allow".
    await page.getByRole("log").getByText("Fixed: the total now counts quantities").waitFor();
    assert.equal(await readFile(file, "utf8"), `${FIXED}\n`);
    await shoot("done");

    // What the model was really told.
    assert.equal(model.requests.length, 4);
    assert.match(JSON.stringify(model.requests[0].messages), /Always be kind to baskets/);
    const outputs = model.requests[3].messages.filter((message) => message.role === "tool").map((message) => message.content);
    assert.match(outputs[0], /fail 1[\s\S]*Exit code 1/);
    assert.match(outputs.at(-1), /pass 1[\s\S]*Exit code 0/);
    assert.ok(!JSON.stringify(model.requests).includes(SECRET));

    await page.getByText("Agent changed 1 file").click();
    await page.getByRole("button", { name: "Undo all agent edits" }).click();
    await page.getByRole("button", { name: "Undo all edits" }).click();
    await until(async () => (await readFile(file, "utf8")) === `${BROKEN}\n`, "undo restores the file");

    // The session is still there after the window reloads.
    if (target === "browser") {
      await page.reload();
      await page.getByRole("log").getByText("Fixed: the total now counts quantities").waitFor();
    }
    assert.deepEqual(problems, []);
  } catch (error) {
    await shoot("failure");
    throw error;
  } finally {
    await app.close();
    model.close();
  }
  const search = spawnSync("grep", ["-rlF", "-e", SECRET, data, project], { encoding: "utf8" });
  assert.equal(search.status, 1, `the key must not be written anywhere: ${search.stdout}${search.stderr}`);
  await rm(dir, { recursive: true, force: true });
}

const targets = process.argv[2] ? [process.argv[2]] : ["browser", "desktop"];
const results = await Promise.allSettled(targets.map(run));
results.forEach((result, i) => {
  console.log(`${result.status === "fulfilled" ? "ok  " : "FAIL"} ${targets[i]}`);
  if (result.status === "rejected") console.error(result.reason);
});
process.exit(results.some((result) => result.status === "rejected") ? 1 : 0);
