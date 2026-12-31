// Builds everything into dist/. The parts do not depend on each other, so they run together.
import { existsSync } from "node:fs";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build as bundle } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const started = Date.now();

const common = {
  absWorkingDir: root,
  bundle: true,
  platform: "node",
  target: "node22",
  sourcemap: true,
  logLevel: "warning",
  // Native, and optional extras of ws that are not installed.
  external: ["node-pty", "electron", "bufferutil", "utf-8-validate"],
};

/** Ours is Apache-2.0. Anything else than these needs a person to look at it first. */
const FINE = /^\(?(MIT|ISC|BSD-2-Clause|BSD-3-Clause|0BSD|Apache-2\.0|BlueOak-1\.0\.0|Unlicense|CC0-1\.0|Python-2\.0)( (OR|AND) [\w.-]+)*\)?$/;

/** The licences of all packages in a bundle, and of those that are shipped beside it as they are. */
async function licenses(inputs, beside) {
  const folders = new Set(beside.map((name) => `node_modules/${name}`));
  for (const input of inputs) {
    const found = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input);
    if (found) folders.add(found[1]);
  }
  const parts = await Promise.all([...folders].sort().map(async (folder) => {
    const { name, version, license } = JSON.parse(await readFile(path.join(root, folder, "package.json"), "utf8"));
    if (!FINE.test(license ?? "")) throw new Error(`${name} ${version} has the licence "${license}". See FINE in scripts/build.mjs.`);
    const files = (await readdir(path.join(root, folder))).filter((file) => /^(licen[cs]e|notice|copying)/i.test(file)).sort();
    const texts = await Promise.all(files.map((file) => readFile(path.join(root, folder, file), "utf8")));
    return `## ${name} - ${version} (${license})\n\n${texts.map((text) => text.trim()).join("\n\n") || "The package has no licence text of its own."}\n`;
  }));
  return `# Licences\n\nKhula's core contains, or comes with, these packages:\n\n${parts.join("\n")}`;
}

async function core() {
  await rm(`${root}/dist/core`, { recursive: true, force: true });
  const { metafile } = await bundle({
    ...common,
    metafile: true,
    entryPoints: { main: "src/core/main.ts", "search-worker": "src/core/workspace/search-worker.ts" },
    outdir: "dist/core",
    format: "esm",
    // Some dependencies are CommonJS and call require() for Node's own modules.
    banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
  });
  await writeFile(`${root}/dist/core/third-party-licenses.md`, await licenses(Object.keys(metafile.inputs), ["node-pty", "typescript", "pyright"]));
}

async function desktop() {
  await rm(`${root}/dist/desktop`, { recursive: true, force: true });
  await bundle({
    ...common,
    entryPoints: { main: "src/desktop/main.ts", preload: "src/desktop/preload.ts" },
    outdir: "dist/desktop",
    format: "cjs",
    outExtension: { ".js": ".cjs" },
  });
}

async function ui() {
  const configFile = `${root}/vite.config.ts`;
  if (!existsSync(configFile)) return console.warn("No vite.config.ts: the window was not built.");
  const { build } = await import("vite");
  process.chdir(root); // The root in the config is relative to the working directory.
  await build({ configFile, logLevel: "warn" });
}

const results = await Promise.allSettled([core(), desktop(), ui()]);
const failures = results.filter((result) => result.status === "rejected");
for (const { reason } of failures) console.error(reason instanceof Error ? reason.message : reason);
if (failures.length > 0) process.exit(1);
console.log(`Built dist/ in ${((Date.now() - started) / 1000).toFixed(1)}s`);
