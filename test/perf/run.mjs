/**
 * Measures what the requirements promise about speed, with the built product:
 *   npm run build && node test/perf/run.mjs [number of files]
 * The model is a stand-in that streams a long answer while text is typed.
 * CHROME names another browser. Nothing here fails: it prints numbers.
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright-core";

const count = Number(process.argv[2] ?? 100_000);
const root = fileURLToPath(new URL("../..", import.meta.url));
const dir = await mkdtemp(path.join(tmpdir(), "khula-perf-"));
const project = path.join(dir, "big");
const say = (what, ms) => console.log(`${what.padEnd(58)} ${Math.round(ms * 10) / 10} ms`);
const at = (list, part) => list.toSorted((a, b) => a - b)[Math.floor((list.length - 1) * part)];

/** 100 files in a folder, 20 folders in a folder. */
for (let i = 0; i < count; i += 100) {
  const folder = path.join(project, `area${Math.floor(i / 2000)}`, `part${(i / 100) % 20}`);
  await mkdir(folder, { recursive: true });
  await Promise.all(Array.from({ length: Math.min(100, count - i) }, (_, n) =>
    writeFile(path.join(folder, `module${i + n}.txt`), `This is file ${i + n}.\n${"Some ordinary text to search through.\n".repeat(20)}`)));
}
await writeFile(path.join(project, "main.ts"), Array.from({ length: 3000 }, (_, n) => `export const value${n}: number = ${n}; // a line of code`).join("\n"));

let streaming = false;
const model = createServer(async (req, res) => {
  for await (const _ of req);
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (choice) => res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, finish_reason: null, ...choice }] })}\n\n`);
  streaming = true;
  for (let n = 0; n < 1500 && !res.destroyed; n++) {
    send({ delta: { role: "assistant", content: n % 40 === 39 ? "\n\n```ts\nconst x = 1;\n```\n\n" : `word${n} **bold** ` } });
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  streaming = false;
  send({ delta: {}, finish_reason: "stop" });
  res.end("data: [DONE]\n\n");
});
await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
await mkdir(path.join(dir, "data"));
await writeFile(path.join(dir, "data/settings.json"), JSON.stringify({ model: { provider: "openai-compatible", model: "m", baseUrl: `http://127.0.0.1:${model.address().port}/v1` } }));

// What was written just now must not still be on its way to the disk.
await promisify(execFile)("sync").catch(() => {});
const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: "chrome" }), args: ["--no-sandbox"] });
const started = performance.now();
const core = spawn(process.execPath, [path.join(root, "dist/core/main.js"), project], { env: { ...process.env, KHULA_DATA_DIR: path.join(dir, "data") }, stdio: ["ignore", "pipe", "inherit"] });
try {
  const url = await new Promise((resolve) => {
    let output = "";
    core.stdout.on("data", (chunk) => { output += chunk; const found = output.match(/http:\S+/); if (found) resolve(found[0]); });
  });
  say("The core is up", performance.now() - started);
  const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
  page.setDefaultTimeout(60_000);
  await page.goto(url);
  await page.getByRole("button", { name: "Trust this folder" }).waitFor();
  say("The window can be used", performance.now() - started);
  await page.getByRole("button", { name: "Trust this folder" }).click();
  await page.getByRole("treeitem", { name: "main.ts", exact: true }).waitFor();
  await page.getByRole("button", { name: "Dismiss message" }).click(); // It lies over the file.

  let from = performance.now();
  await page.getByRole("treeitem", { name: "main.ts", exact: true }).click();
  await page.locator(".code-host:visible .view-lines").first().waitFor();
  say("A file of 3,000 lines is open", performance.now() - from);

  await page.waitForTimeout(3000);
  const find = async (text, what) => {
    from = performance.now();
    await page.keyboard.press("Control+p");
    await page.keyboard.type(text);
    await page.getByRole("option").filter({ hasText: `${text}.txt` }).first().waitFor();
    say(what, performance.now() - from);
    await page.keyboard.press("Escape");
  };
  await find(`module${count - 1}`, `Find a file by name among ${count.toLocaleString("en")}, first time`);
  await find(`module${count - 7}`, "The same again");

  /** Time from the key to the first frame that shows the letter, as the browser measures it. */
  const type = async (what, text) => {
    await page.locator(".code-host:visible .view-line").nth(3).click();
    await page.evaluate(() => {
      window.delays = [];
      document.addEventListener("keydown", (event) => {
        const at = event.timeStamp;
        requestAnimationFrame(() => { const port = new MessageChannel(); port.port1.onmessage = () => window.delays.push(performance.now() - at); port.port2.postMessage(0); });
      }, { capture: true, signal: (window.stopTyping = new AbortController()).signal });
    });
    for (const letter of text) { await page.keyboard.type(letter); await page.waitForTimeout(40); }
    await page.waitForTimeout(200);
    const delays = await page.evaluate(() => { window.stopTyping.abort(); return window.delays; });
    say(`${what}, half of the letters within`, at(delays, 0.5));
    say(`${what}, 95 of 100 within`, at(delays, 0.95));
  };
  const text = "// the quick brown fox jumps over the lazy dog and types on ".repeat(3);
  await type("Typing", text);
  await page.getByLabel("Message to the agent").fill("Write a lot");
  await page.keyboard.press("Enter");
  while (!streaming) await page.waitForTimeout(50);
  await page.waitForTimeout(1500);
  await type("Typing while the agent writes", text);
  if (!streaming) console.log("(The agent had finished before the typing ended.)");
  if (process.platform === "linux") console.log(`Memory of the core: ${Math.round(Number(execFileSync("ps", ["-o", "rss=", "-p", String(core.pid)])) / 1024)} MB`);

  from = performance.now();
  await page.keyboard.press("Control+Shift+f");
  await page.getByRole("searchbox").first().fill(`This is file ${count - 1}.`);
  await page.keyboard.press("Enter");
  await page.getByText(`module${count - 1}.txt`).first().waitFor();
  say("Search the text of all files", performance.now() - from);
} finally {
  await browser.close();
  core.kill();
  model.closeAllConnections();
  model.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
