/** Runs after `npm install`. */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

// node-pty 1.1 ships this program for macOS without the permission to run it, so no terminal opens.
for (const arch of ["arm64", "x64"]) {
  const helper = fileURLToPath(new URL(`../node_modules/node-pty/prebuilds/darwin-${arch}/spawn-helper`, import.meta.url));
  if (existsSync(helper)) chmodSync(helper, 0o755);
}

const electron = fileURLToPath(new URL("../node_modules/electron/install.js", import.meta.url));
if (!existsSync(electron) || spawnSync(process.execPath, [electron], { stdio: "inherit" }).status !== 0) {
  console.log("Electron was not downloaded: the browser version still works.");
}
