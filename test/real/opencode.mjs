/**
 * The REAL opencode as another agent, through Khula's Settings and chat panel.
 * Only its model is a script, so this costs nothing.
 *   npm run build && CHROME=<chromium> node test/real/opencode.mjs <path to the opencode program>
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const [opencode] = process.argv.slice(2);
if (!opencode) {
  console.error("Usage: node test/real/opencode.mjs <path to the opencode program>");
  process.exit(2);
}
const dir = await mkdtemp(path.join(tmpdir(), "khula-opencode-"));
const root = path.join(dir, "project");
const home = path.join(dir, "home");
await Promise.all([mkdir(root), mkdir(home)]);
const file = path.join(root, "a.txt");
await writeFile(file, "one\ntwo\n");

/** What the scripted model does, a tool call or a last word for each request. */
const SCRIPT = [
  ["read", { filePath: file }], ["edit", { filePath: file, oldString: "two", newString: "2" }],
  ["bash", { command: "echo changed > b.txt", description: "Write another file" }], "The second line is now a digit.",
  ["edit", { filePath: file, oldString: "one", newString: "1" }], "I remember the second line.",
];
const asked = [];
const model = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  const { tools, messages } = JSON.parse(body);
  // It also asks for a title, without tools.
  const step = tools?.length ? SCRIPT[asked.push(messages) - 1] ?? "Done." : "A title";
  response.writeHead(200, { "content-type": "text/event-stream" });
  const send = (extra) => response.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [], ...extra })}\n\n`);
  const delta = typeof step === "string" ? { content: step }
    : { tool_calls: [{ index: 0, id: `call_${asked.length}`, type: "function", function: { name: step[0], arguments: JSON.stringify(step[1]) } }] };
  send({ choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] });
  send({ choices: [{ index: 0, delta: {}, finish_reason: typeof step === "string" ? "stop" : "tool_calls" }] });
  send({ usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  response.end("data: [DONE]\n\n");
});
await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));

const core = spawn(process.execPath, [fileURLToPath(new URL("../../dist/core/main.js", import.meta.url)), root], {
  env: { ...process.env, KHULA_DATA_DIR: path.join(dir, "data"), NO_PROXY: "127.0.0.1,localhost" }, stdio: ["ignore", "pipe", "inherit"],
});
const url = await new Promise((resolve, reject) => {
  let output = "";
  core.stdout.on("data", (chunk) => { const found = (output += chunk).match(/http:\S+/); if (found) resolve(found[0]); });
  core.on("exit", () => reject(new Error("The core ended.")));
});
const chrome = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: "chrome" }), args: process.getuid?.() === 0 ? ["--no-sandbox"] : [] });
const page = await chrome.newPage({ viewport: { width: 1360, height: 860 } });
page.setDefaultTimeout(20_000);
const shots = process.env.KHULA_SHOTS;
const shoot = (name) => shots && page.screenshot({ path: path.join(shots, `opencode-${name}.png`) });
const card = (name) => page.getByRole("region", { name });
const send = async (text) => { await page.getByLabel("Message to the agent").fill(text); await page.keyboard.press("Enter"); };
const text = () => readFile(file, "utf8");
try {
  await page.goto(url);
  await page.getByRole("button", { name: "Trust this folder" }).click();
  await page.keyboard.press("Control+,");
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("button", { name: "opencode", exact: true }).click();
  await settings.getByLabel("Program").fill(path.resolve(opencode));
  await settings.getByLabel("Arguments, one per line").last().fill("acp");
  // The variable of the preset, plus the scripted model.
  const variables = settings.getByLabel("Variables");
  const [name, ...rest] = (await variables.inputValue()).split("=");
  const config = { ...JSON.parse(rest.join("=")), model: "local/m", small_model: "local/m", provider: { local: {
    npm: "@ai-sdk/openai-compatible", name: "Local", options: { baseURL: `http://127.0.0.1:${model.address().port}/v1`, apiKey: "none" }, models: { m: { name: "m", tool_call: true } } } } };
  await variables.fill(`${name}=${JSON.stringify(config)}\nHOME=${home}`);
  await settings.getByRole("button", { name: "Save agent" }).click();
  await settings.getByRole("button", { name: "Edit opencode" }).waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".model-button").click();
  await page.getByRole("menuitemradio", { name: /opencode/ }).click();

  await send("Make the second line a digit.");
  const edit = card(/^Let opencode change this file/);
  await edit.getByRole("button", { name: /once/i }).waitFor();
  assert.equal(await text(), "one\ntwo\n");
  await shoot("edit");
  await edit.getByRole("button", { name: /once/i }).click();
  const command = card("Let opencode run this command?");
  await command.getByText("echo changed > b.txt").first().waitFor();
  assert.equal(await text(), "one\n2\n");
  await shoot("command");
  await command.getByRole("button", { name: /once/i }).click();
  await page.getByText("The second line is now a digit.", { exact: true }).waitFor();
  assert.equal(await readFile(path.join(root, "b.txt"), "utf8"), "changed\n");
  await shoot("done");

  // The conversation goes on, and a no is a no.
  await send("Now the first line.");
  await edit.getByRole("button", { name: "Deny\u2026" }).click();
  await edit.getByRole("button", { name: "Deny", exact: true }).click();
  await page.getByLabel("Message to the agent").and(page.getByPlaceholder(/change or a fix/)).waitFor();
  assert.equal(await text(), "one\n2\n");
  assert.ok(JSON.stringify(asked.at(-1)).includes("The second line is now a digit."), "it remembers the conversation");
  await page.getByText("Agent changed 1 file").click();
  await page.getByRole("button", { name: "Undo all agent edits" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Undo all edits" }).click();
  for (let i = 0; i < 50 && await text() !== "one\ntwo\n"; i++) await page.waitForTimeout(100);
  assert.equal(await text(), "one\ntwo\n");
  await shoot("undone");
  console.log(`ok    opencode works in Khula (${asked.length} requests to its model)`);
} catch (error) {
  await shoot("failed");
  throw error;
} finally {
  await chrome.close();
  core.kill();
  model.close();
  model.closeAllConnections();
  await new Promise((resolve) => setTimeout(resolve, 1000));
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}
