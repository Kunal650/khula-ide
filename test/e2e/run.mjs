/**
 * The whole product, with only the model replaced: the built core and window
 * fix a real bug in a real folder.
 *   npm run test:e2e                               all of them, side by side
 *   node test/e2e/run.mjs browser|desktop|terminal some of them
 * KHULA_APP=release/linux-unpacked/khula-ide tests a packaged app instead.
 * Desktop needs a display (xvfb-run on a server). KHULA_SHOTS keeps screenshots.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { _electron, chromium } from "playwright-core";
import { BROKEN, FIXED, startModel } from "./model-server.mjs";
import { runTerminal } from "./terminal.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const shots = process.env.KHULA_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
/** Chromium refuses its own sandbox when run as root, as in many containers. */
const flags = process.getuid?.() === 0 ? ["--no-sandbox"] : [];
const browser = process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: "chrome" };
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
    const core = spawn(process.execPath, [path.join(root, "dist/core/main.js"), ...(project ? [project] : [])], { env, stdio: ["ignore", "pipe", "inherit"] });
    let output = "";
    core.stdout.on("data", (data) => (output += data));
    await until(() => /http:\S+/.test(output), "the core prints its address");
    const chrome = await chromium.launch({ ...browser, args: flags });
    const page = await chrome.newPage({ viewport: { width: 1360, height: 860 } });
    await page.goto(output.match(/http:\S+/)[0]);
    return { page, close: async () => { await chrome.close(); core.kill(); } };
  },
  async desktop(project, env) {
    const app = await _electron.launch(process.env.KHULA_APP
      ? { executablePath: process.env.KHULA_APP, args: [...flags, ...(project ? [project] : [])], env }
      : { args: [...flags, root, ...(project ? [project] : [])], env });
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
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { total } from "./basket.mjs";\nconsole.log("in the sandbox:", process.env.KHULA_SANDBOX);\ntest("counts quantities", () => assert.equal(total([{ price: 2, quantity: 3 }]), 6));\n');
  await writeFile(path.join(project, "AGENTS.md"), "Always be kind to baskets.\n");
  await writeFile(path.join(project, "typed.ts"), 'import { total } from "./basket.mjs";\nconst text: string = 5;\nexport { text, total };\n');
  await writeFile(path.join(project, "typed.py"), 'text: str = 5\n');
  execFileSync("git", ["init", "-q"], { cwd: project });
  const model = await startModel();
  await writeFile(path.join(data, "settings.json"),
    JSON.stringify({ model: { provider: "openai-compatible", model: "scripted", baseUrl: model.baseUrl } }));

  await writeFile(path.join(data, "mcp.json"), JSON.stringify([
    { name: "shop", enabled: true, secretNames: [], transport: "stdio", command: process.execPath,
      // Slow to start, as many real servers are: the first message has to wait for it.
      args: ["-e", `setTimeout(() => import(${JSON.stringify(pathToFileURL(path.join(root, "test/mcp/stdio-server.mjs")).href)}), 2000)`] },
  ]));

  const env = { ...process.env, KHULA_DATA_DIR: data, XDG_CONFIG_HOME: path.join(dir, "config"), ANTHROPIC_API_KEY: SECRET };
  delete env.NODE_TEST_CONTEXT;
  const app = await launch[target](project, env);
  const { page } = app;
  page.setDefaultTimeout(30_000);
  const problems = [];
  page.on("pageerror", (error) => problems.push(error.message));
  const shoot = (name) => shots && page.screenshot({ path: path.join(shots, `${target}-${name}.png`) });
  const card = (name) => page.getByRole("region", { name });
  try {
    await page.getByRole("button", { name: "Trust this folder" }).click();

    // The agent's commands run in the sandbox of this system, if it has one.
    await page.keyboard.press("ControlOrMeta+,");
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByText("You are asked about each command as before").waitFor();
    const choice = settings.getByLabel("Run the agent\u2019s commands in a sandbox");
    const sandbox = await choice.isEnabled();
    assert.ok(sandbox || !process.env.KHULA_NEEDS_SANDBOX, await settings.innerText());
    if (sandbox) {
      await choice.check();
      await settings.getByRole("button", { name: "Save sandbox" }).click();
      await settings.getByText("Sandbox saved.").waitFor();
    }
    console.log(`${target}: ${sandbox ? "with" : "without"} the sandbox`);
    await page.keyboard.press("Escape");
    await settings.waitFor({ state: "detached" });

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

    // The second test run is covered by "always allow". The MCP tool is not.
    await page.getByRole("log").getByText("Now I will run the tests again.").waitFor();
    const tool = page.getByRole("region").filter({ has: page.getByRole("button", { name: /^Always allow this tool/ }) }).last();
    await tool.getByText("basket fixed").first().waitFor();
    await shoot("mcp");
    await tool.getByRole("button", { name: "Run once" }).click();

    await page.getByRole("log").getByText("Fixed: the total now counts quantities").waitFor();
    assert.equal(await readFile(file, "utf8"), `${FIXED}\n`);
    await shoot("done");

    // What the model was really told.
    assert.equal(model.requests.length, 4);
    assert.match(JSON.stringify(model.requests[0].messages), /Always be kind to baskets/);
    const outputs = model.requests[3].messages.filter((message) => message.role === "tool").map((message) => message.content);
    assert.match(outputs[0], /fail 1[\s\S]*Exit code 1/);
    assert.match(outputs[0], sandbox ? /in the sandbox: 1/ : /in the sandbox: undefined/);
    assert.match(outputs.at(-1), /basket fixed/);
    assert.match(outputs.at(-2), /pass 1[\s\S]*Exit code 0/);
    assert.ok(!JSON.stringify(model.requests).includes(SECRET));

    // Both real language servers find the mistake in their file.
    for (const [name, language] of [["typed.ts", "TypeScript"], ["typed.py", "Python"]]) {
      await page.getByRole("treeitem", { name, exact: true }).click();
      await page.getByRole("tab", { name, exact: true }).waitFor();
      await page.getByTitle(new RegExp(`${language}.* support is on`)).waitFor({ timeout: 40_000 });
      await page.locator(".code-host:visible .squiggly-error").first().waitFor({ timeout: 40_000 });
    }
    await shoot("languages");

    await page.getByText("Agent changed 1 file").click();
    await page.getByRole("button", { name: "Undo all agent edits" }).click();
    await page.getByRole("button", { name: "Undo all edits" }).click();
    await until(async () => (await readFile(file, "utf8")) === `${BROKEN}\n`, "undo restores the file");

    // The session is still there after the window reloads.
    if (target === "browser") {
      await page.reload();
      await page.getByRole("log").getByText("Fixed: the total now counts quantities").waitFor();
    }
    // A real shell. The sum is worked out by it, so that the typed text alone is not enough.
    await page.getByTitle("Show or hide the terminal").click();
    const screen = page.locator(".xterm-rows");
    await until(async () => /[$#>%]/.test(await screen.innerText()), "the shell shows its prompt", 40_000);
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.type("echo $((6*7))khula");
    await page.keyboard.press("Enter");
    await until(async () => /42\s*khula/.test(await screen.innerText()), "the shell answers", 20_000);
    await shoot("terminal");

    // An image reaches the model as an image.
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    await page.locator(".composer input[type=file]").setInputFiles({ name: "shot.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
    await page.getByAltText("Attached image 1").waitFor();
    await page.getByLabel("Message to the agent").fill("What is this?");
    await page.keyboard.press("Enter");
    await page.getByRole("log").getByAltText("Image 1").waitFor();
    await until(() => model.requests.length === 5, "the model is asked");
    assert.match(JSON.stringify(model.requests[4].messages.at(-1)), /"image_url":\{"url":"data:image\/png;base64,/);
    if (target === "desktop") {
      const { version } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
      assert.equal(await page.evaluate(() => window.khulaDesktop.version()), version);
      assert.match(await page.evaluate(() => window.khulaDesktop.installUpdate().catch((error) => error.message)), /Look for a new version first/);
      assert.equal(await page.evaluate(() => window.khulaDesktop.notify("approval")), undefined);
      assert.match(await page.evaluate(() => window.khulaDesktop.notify("other words").catch((error) => error.message)), /Not allowed/);
    }
    assert.deepEqual(problems, []);
  } catch (error) {
    await shoot("failure");
    const seen = await page.locator("body").innerText({ timeout: 2_000 }).catch(() => "nothing");
    console.error(`${target}, on screen when it failed:\n${seen}\n`);
    throw error;
  } finally {
    await app.close();
    model.close();
  }
  // Started again without a folder, it offers the last one, which is still trusted.
  const second = await launch[target](null, env);
  try {
    await second.page.locator(".recent-open").first().click({ timeout: 30_000 });
    await second.page.getByRole("treeitem", { name: "basket.mjs", exact: true }).waitFor();
    assert.equal(await second.page.getByRole("button", { name: "Trust this folder" }).count(), 0);
    // The chat and the open files are back as well.
    await second.page.getByRole("log").getByText("Fixed: the total now counts quantities").first().waitFor();
    await second.page.getByRole("tab", { name: "typed.py", exact: true }).waitFor();
  } finally {
    await second.close();
  }
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || entry.parentPath.startsWith(path.join(dir, "config"))) continue;
    const name = path.join(entry.parentPath, entry.name);
    assert.ok(!(await readFile(name)).includes(SECRET), `the key must not be written anywhere: ${name}`);
  }
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

const targets = process.argv[2] ? process.argv.slice(2) : ["browser", "desktop", "terminal"];
const results = await Promise.allSettled(targets.map((target) => (target === "terminal" ? runTerminal(root) : run(target))));
results.forEach((result, i) => {
  console.log(`${result.status === "fulfilled" ? "ok  " : "FAIL"} ${targets[i]}`);
  if (result.status === "rejected") console.error(result.reason);
});
process.exit(results.some((result) => result.status === "rejected") ? 1 : 0);
