// Builds everything into dist/. The parts do not depend on each other, so they run together.
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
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

async function core() {
  await rm(`${root}/dist/core`, { recursive: true, force: true });
  await bundle({
    ...common,
    entryPoints: { main: "src/core/main.ts", "search-worker": "src/core/workspace/search-worker.ts" },
    outdir: "dist/core",
    format: "esm",
    // Some dependencies are CommonJS and call require() for Node's own modules.
    banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
  });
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
