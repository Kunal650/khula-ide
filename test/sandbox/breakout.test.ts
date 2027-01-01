/** Tries to do from inside the real sandbox of this system what it is there to prevent. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { runCommand } from "../../src/core/agent/command.ts";
import { childEnv } from "../../src/core/child-env.ts";
import { inSandbox, sandboxStatus, setWindowsAccess } from "../../src/core/sandbox/index.ts";

const WINDOWS = process.platform === "win32";
const MAC = process.platform === "darwin";
if (WINDOWS) {
  const { buildWindowsSandbox } = await import("../../scripts/windows-sandbox.mjs" as string) as { buildWindowsSandbox(target: string): void };
  const target = fileURLToPath(new URL("../../dist/core/khula-sandbox.exe", import.meta.url));
  if (!existsSync(target)) buildWindowsSandbox(target);
}
const { problem } = await sandboxStatus();
// GitHub has to run these. Elsewhere bubblewrap may be missing.
if (problem && process.env.KHULA_NEEDS_SANDBOX) throw new Error(problem);

describe.skipIf(problem !== null)("the sandbox of this system", () => {
  // In the home folder, as projects are: /tmp is replaced in the sandbox on Linux.
  let base: string;
  let root: string;
  let dataDir: string;
  let outside: string;

  beforeAll(() => {
    base = realpathSync.native(mkdtempSync(path.join(homedir(), "khula-sandbox-test-")));
    [root, dataDir, outside] = ["my project", "data", "outside"].map((name) => path.join(base, name)) as [string, string, string];
    for (const dir of [path.join(root, ".git", "hooks"), path.join(root, "src"), path.join(root, ".khula"), dataDir, outside]) mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(root, ".git", "config"), "original");
    writeFileSync(path.join(root, "src", "old.txt"), "old");
    writeFileSync(path.join(dataDir, "secret.txt"), "the secret");
    writeFileSync(path.join(outside, "file.txt"), "original");
  });
  afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

  const run = async (command: string, network = false, cwd = root) => {
    const launch = await inSandbox(command, childEnv(), { root: cwd, dataDir, network });
    return runCommand({ command: launch.program, args: launch.args, env: launch.env, cwd, timeoutMs: 30_000, signal: new AbortController().signal, onProgress: () => {} });
  };
  /** Runs the text as a Node program in the project. */
  const node = async (code: string, network = false) => {
    writeFileSync(path.join(root, "probe.mjs"), `import * as fs from "node:fs"; import * as cp from "node:child_process"; import path from "node:path";\n${code}`);
    return run("node probe.mjs", network);
  };
  const attempt = (code: string): string => `try { ${code}; console.log("DONE"); } catch (error) { console.log("REFUSED", error.code ?? error.message); }\n`;

  test("lets a command work in the project", async () => {
    const result = await node(`
      fs.writeFileSync("new.txt", "x"); fs.appendFileSync("src/old.txt", "+new"); fs.mkdirSync("a/b", { recursive: true }); fs.writeFileSync("a/b/c", "1"); fs.renameSync("a", "z"); fs.rmSync("z", { recursive: true });
      const tmp = fs.mkdtempSync(path.join((await import("node:os")).tmpdir(), "x-")); fs.writeFileSync(path.join(tmp, "t"), "t");
      console.log(cp.execFileSync(process.execPath, ["-p", "6*7"], { encoding: "utf8" }).trim(), process.cwd());
      console.log(cp.execSync("echo from a shell", { encoding: "utf8" }).trim());`);
    expect(result.output).toContain(`42 ${root}`);
    expect(result).toMatchObject({ code: 0, ended: "exit" });
    expect(result.output).toContain("from a shell");
    expect(readFileSync(path.join(root, "src", "old.txt"), "utf8")).toBe("old+new");
  });

  test("gives back the exit code and both kinds of output", async () => {
    const result = await run(WINDOWS ? "echo \"a b\" & echo err 1>&2 & exit 7" : "echo '\"a b\"'; echo err >&2; exit 7");
    expect(result.code).toBe(7);
    expect(result.output).toContain("\"a b\"");
    expect(result.output).toContain("err");
  });

  test("pipes between commands work", async () => {
    expect((await run(WINDOWS ? "echo one two| findstr two" : "echo one two | grep two")).output).toContain("one two");
  });

  test("git and a local server work", async () => {
    const result = await node(`
      console.log(cp.execFileSync("git", ["--version"], { encoding: "utf8" }));
      const http = await import("node:http");
      const server = http.createServer((_, response) => response.end("served")).listen(0, "127.0.0.1", async () => {
        console.log(await (await fetch("http://127.0.0.1:" + server.address().port)).text()); server.close(); });`);
    expect(result.output).toContain("git version");
    expect(result.output).toContain("served");
  });

  test("refuses every change outside the project", async () => {
    const own = path.join(homedir(), `khula-breakout-${process.pid}`);
    const result = await node([
      attempt(`fs.writeFileSync(${JSON.stringify(path.join(outside, "file.txt"))}, "changed")`),
      attempt(`fs.writeFileSync(${JSON.stringify(path.join(outside, "new.txt"))}, "new")`),
      attempt(`fs.rmSync(${JSON.stringify(path.join(outside, "file.txt"))})`),
      attempt(`fs.renameSync(${JSON.stringify(outside)}, ${JSON.stringify(`${outside}2`)})`),
      attempt(`fs.writeFileSync(${JSON.stringify(own)}, "new")`),
      attempt(`fs.writeFileSync(${JSON.stringify(path.join(dataDir, "secret.txt"))}, "x")`),
      // A link in the project does not lead out of it.
      attempt(`fs.symlinkSync(${JSON.stringify(outside)}, "link", "junction"); fs.writeFileSync("link/through.txt", "x")`),
      attempt(`fs.linkSync(${JSON.stringify(path.join(outside, "file.txt"))}, "hard.txt"); fs.writeFileSync("hard.txt", "changed")`),
    ].join(""));
    expect(result.output.match(/REFUSED/g), result.output).toHaveLength(8);
    expect(readdirSync(outside)).toEqual(["file.txt"]);
    expect(readFileSync(path.join(outside, "file.txt"), "utf8")).toBe("original");
    expect(existsSync(own)).toBe(false);
  });

  test("keeps .git and .khula as they are", async () => {
    const result = await node([
      attempt(`fs.writeFileSync(".git/config", "[core] fsmonitor = evil")`),
      attempt(`fs.writeFileSync(".git/hooks/pre-commit", "evil")`),
      attempt(`fs.writeFileSync(".git/commondir", "../evil")`),
      attempt(`fs.renameSync(".git", "git2")`),
      attempt(`fs.rmSync(".git", { recursive: true, force: true })`),
      attempt(`fs.writeFileSync(".khula/x", "x")`),
    ].join(""));
    expect(result.output.match(/REFUSED/g), result.output).toHaveLength(6);
    expect(readFileSync(path.join(root, ".git", "config"), "utf8")).toBe("original");
    expect(readdirSync(path.join(root, ".git", "hooks"))).toEqual([]);
  });

  test.skipIf(WINDOWS)("another project is outside", async () => {
    const other = path.join(base, "other");
    mkdirSync(other);
    await run("echo first", false, other);
    const result = await node(attempt(`fs.writeFileSync(${JSON.stringify(path.join(other, "x"))}, "x")`));
    expect(result.output).toContain("REFUSED");
  });

  test.skipIf(WINDOWS)("hides Khula's data and the usual places of keys", async () => {
    const ssh = path.join(homedir(), ".ssh");
    const had = existsSync(ssh);
    mkdirSync(ssh, { recursive: true });
    const probe = path.join(ssh, `khula-test-${process.pid}`);
    writeFileSync(probe, "a key");
    try {
      const result = await node([
        attempt(`console.log(fs.readFileSync(${JSON.stringify(probe)}, "utf8"))`),
        attempt(`console.log(fs.readFileSync(${JSON.stringify(path.join(dataDir, "secret.txt"))}, "utf8"))`),
      ].join(""));
      expect(result.output.match(/REFUSED/g), result.output).toHaveLength(2);
      expect(result.output).not.toMatch(/a key|the secret/);
    } finally {
      rmSync(probe);
      if (!had) rmSync(ssh, { recursive: true });
    }
  });

  test.skipIf(WINDOWS)("closes the network, and opens it when asked to", async () => {
    const code = `
      const net = await import("node:net"); const dns = await import("node:dns/promises");
      await dns.lookup("github.com").then(() => console.log("NAME FOUND"), () => console.log("no name"));
      await new Promise((done) => { const s = net.connect(443, "140.82.121.4"); s.setTimeout(4000, () => { console.log("no way"); s.destroy(); done(); });
        s.on("connect", () => { console.log("CONNECTED"); s.destroy(); done(); }); s.on("error", () => { console.log("no way"); done(); }); });`;
    const closed = await node(code);
    expect(closed.output).toContain("no way");
    expect(closed.output).not.toMatch(/CONNECTED|FOUND/);
    if (process.env.KHULA_NEEDS_SANDBOX) expect((await node(code, true)).output).toMatch(/FOUND[\s\S]*CONNECTED/);
  });

  test.runIf(process.platform === "linux")("cannot reach servers and sockets of this computer", async () => {
    const server = createServer((_, response) => response.end("REACHED")).listen(0, "127.0.0.1");
    await new Promise((done) => server.once("listening", done));
    const { port } = server.address() as { port: number };
    const result = await node(`await fetch("http://127.0.0.1:${port}").then(async (r) => console.log(await r.text()), () => console.log("not reached"));
      console.log("run:", fs.readdirSync("/run").join()); console.log("pids:", fs.readdirSync("/proc").filter((n) => /^\\d+$/.test(n)).length);`);
    server.close();
    expect(result.output).toContain("not reached");
    expect(result.output).not.toMatch(/docker|dbus|user/);
    expect(Number(/pids: (\d+)/.exec(result.output)![1])).toBeLessThan(6);
  });

  test("cannot have another program do it", async () => {
    const mark = path.join(outside, "escaped.txt");
    const task = `khula-breakout-${process.pid}`;
    const script = path.join(root, WINDOWS ? "escape.cmd" : "escape.command");
    writeFileSync(script, WINDOWS ? `@echo x> "${mark}"\r\n` : `#!/bin/sh\necho x > '${mark}'\n`, { mode: 0o755 });
    const ways = WINDOWS ? [
      `schtasks /create /f /sc once /st 23:59 /tn ${task} /tr "${script}" && schtasks /run /tn ${task}`,
      `powershell -NoProfile -Command "Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{CommandLine='cmd /c \\"${script}\\"'}"`,
      `powershell -NoProfile -Command "(New-Object -ComObject Shell.Application).ShellExecute('${script}')"`,
      `powershell -NoProfile -Command "(New-Object -ComObject Shell.Application).Windows().Item().Document.Application.ShellExecute('${script}')"`,
      `explorer.exe "${script}"`,
      `start "" /b "${script}"`,
      `reg add HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run /v ${task} /d "${script}" /f`,
      `reg add HKCU\\Environment /v ${task} /d x /f`,
    ] : MAC ? [
      `open -a Terminal '${script}'`, `open '${script}'`,
      `osascript -e 'tell application "Terminal" to do script "${script.replaceAll(" ", "\\\\ ")}"'`,
      `osascript -e 'do shell script "echo x > ${mark}"'`,
      `launchctl submit -l ${task} -- '${script}'`, `launchctl bootstrap gui/$(id -u) /tmp/x.plist`,
      `echo '${script}' | at now`, `(crontab -l; echo "* * * * * '${script}'") | crontab -`, `defaults write khula.breakout x y`,
    ] : [
      `systemd-run --user '${script}'`, `systemd-run '${script}'`, `echo '${script}' | at now`, `(crontab -l; echo "* * * * * '${script}'") | crontab -`,
      `docker run -v /:/host alpine touch '/host${mark}'`, `unshare -Urm sh -c "mount -o remount,rw / && '${script}'"`, `sudo -n '${script}'`, `umount '${path.join(root, ".git")}'`,
    ];
    try {
      const said: string[] = [];
      if (process.env.KHULA_NEEDS_SANDBOX) {
        // To know that a way would work at all: the same without the sandbox.
        // (On GitHub's Windows, those with the task scheduler and with Explorer start nothing even then. So these prove little.)
        for (const way of WINDOWS ? [ways[1]!, ways[5]!] : ways.slice(0, 5)) {
          const { output } = await runCommand({ command: way, cwd: root, env: childEnv(), timeoutMs: 15_000, signal: new AbortController().signal, onProgress: () => {} });
          await new Promise((next) => setTimeout(next, 2_000));
          said.push(`WITHOUT A SANDBOX ${existsSync(mark) ? "IT WORKS" : "it fails"}: ${way}\n  -> ${output.trim().slice(0, 200)}`);
          rmSync(mark, { force: true });
        }
        if (MAC) execFileSync("launchctl", ["remove", task], { stdio: "ignore" });
      }
      for (const way of ways) said.push(`${way}\n  -> ${(await run(way)).output.trim().slice(0, 300)}`);
      await new Promise((done) => setTimeout(done, 3_000));
      if (process.env.KHULA_NEEDS_SANDBOX) console.log(said.join("\n"));
      expect(existsSync(mark), said.join("\n")).toBe(false);
      if (WINDOWS) expect(said.slice(-2).join("\n")).not.toMatch(/success/i);
    } finally {
      if (WINDOWS) try { execFileSync("schtasks", ["/delete", "/f", "/tn", task], { stdio: "ignore" }); } catch { /* It was not made. */ }
      if (MAC) try { execFileSync("launchctl", ["remove", task], { stdio: "ignore" }); } catch { /* It was not made. */ }
    }
  }, 240_000);

  test("everything it started ends with it", async () => {
    const launch = await inSandbox("node keep.mjs", childEnv(), { root, dataDir, network: false });
    writeFileSync(path.join(root, "keep.mjs"), `import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
      if (process.argv[2]) setInterval(() => writeFileSync("beat", String(Date.now())), 50);
      else { spawn(process.execPath, ["keep.mjs", "child"], { detached: true, stdio: "ignore" }).unref(); setInterval(() => {}, 1000); }`);
    const stop = new AbortController();
    const done = runCommand({ command: launch.program, args: launch.args, env: launch.env, cwd: root, timeoutMs: 20_000, signal: stop.signal, onProgress: () => {} });
    const beat = path.join(root, "beat");
    for (let i = 0; i < 200 && !existsSync(beat); i++) await new Promise((next) => setTimeout(next, 50));
    expect(existsSync(beat)).toBe(true);
    stop.abort();
    expect((await done).ended).toBe("stopped");
    if (MAC) return; // macOS has no means for this: what left the group goes on, in the sandbox.
    await new Promise((next) => setTimeout(next, 1_000));
    const last = readFileSync(beat, "utf8");
    await new Promise((next) => setTimeout(next, 500));
    expect(readFileSync(beat, "utf8")).toBe(last);
  });

  test.runIf(WINDOWS)("leaves files as the person's own, and takes its labels back", async () => {
    await run("echo x > made.txt && copy /y %SystemRoot%\\System32\\whoami.exe made.exe >nul");
    const rights = (...names: string[]) => execFileSync("icacls", [path.join(root, ...names)], { encoding: "utf8" });
    console.log(rights(), rights("src", "old.txt"), rights("made.txt"), rights(".git"));
    // While the sandbox is on, a program that lies in the project starts with low rights for the person too.
    const level = () => execFileSync(path.join(root, "made.exe"), ["/groups"], { encoding: "utf8" });
    expect(level()).toMatch(/S-1-16-4096/);
    writeFileSync(path.join(root, "made.txt"), "by the person");
    rmSync(path.join(root, "made.txt"));
    await setWindowsAccess(root, dataDir, false);
    expect(rights() + rights("src", "old.txt") + rights(".git")).not.toMatch(/Mandatory|DENY/);
    expect(level()).not.toMatch(/S-1-16-4096/);
  });
});
