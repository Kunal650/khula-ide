import { defineConfig } from "vite";

// Vitest also reads this file; it must keep looking for tests from the repo root.
const testing = Boolean(process.env["VITEST"]);

export default defineConfig({
  root: testing ? "." : "src/ui",
  // Relative URLs, so the window works on any port.
  base: "./",
  publicDir: false,
  worker: { format: "es" },
  build: {
    outDir: "../../dist/ui",
    emptyOutDir: true,
    target: "es2023",
    // The page runs under a strict CSP: ship real files, never data: URLs or inline scripts.
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    chunkSizeWarningLimit: 8000,
    license: { fileName: "third-party-licenses.md" },
  },
});
