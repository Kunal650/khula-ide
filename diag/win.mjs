import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const src = fs.readFileSync("src/core/sandbox/windows.cs", "utf8");
const csc = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";
const sh = (p, a, o = {}) => { const r = spawnSync(p, a, { encoding: "utf8", ...o }); return `[${r.status}] ${(r.stdout + r.stderr).trim()}`; };
let n = 0;
for (const label of ["S:(ML;OICI;;;;ME)", "S:(ML;OICI;NX;;;ME)", "S:(ML;OICI;NR;;;ME)", "S:(ML;OICI;NW;;;LW)", "S:(ML;OICI;;;;LW)"]) for (const deny of [true, false]) {
  const base = fs.mkdtempSync(path.join(os.homedir(), "diag-")); const root = path.join(base, "p");
  fs.mkdirSync(path.join(root, ".git"), { recursive: true }); fs.writeFileSync(path.join(root, ".git", "config"), "o"); fs.mkdirSync(path.join(root, "sub")); fs.writeFileSync(path.join(root, "sub", "old"), "o");
  let text = src.replace("S:(ML;OICI;;;;ME)", label);
  if (!deny) text = text.replace(/Change\(path, new FileSystemAccessRule\(Me\(\), FileSystemRights\.DeleteSubdirectoriesAndFiles, AccessControlType\.Deny\), true\);/, "");
  const cs = path.join(base, "h.cs"), exe = path.join(os.tmpdir(), `h${++n}.exe`);
  fs.writeFileSync(cs, text); execFileSync(csc, ["/nologo", `/out:${exe}`, cs]);
  const run = (c) => sh(exe, ["run", "--write", root, "--keep", path.join(root, ".git"), "--cwd", root, "--command", c]);
  console.log(`\n=== ${label} deny=${deny}`);
  for (const c of ["echo x > new.txt", "echo x >> sub\\old", "mkdir d && echo y > d\\f && del d\\f && rmdir d", "copy /y C:\\Windows\\System32\\whoami.exe w.exe", "ren .git git2", "echo x > .git\\config", "echo x > .git\\new", "whoami /groups | findstr Mandatory"]) console.log(c, "->", run(c));
  for (const f of ["", "new.txt", "sub", "sub\\old", ".git", "w.exe"]) console.log(sh("icacls", [path.join(root, f)]).replace(/\s+/g, " "));
  if (fs.existsSync(path.join(root, "w.exe"))) console.log("outside:", sh(path.join(root, "w.exe"), ["/groups"]).split("\n").filter((l) => /Mandatory/.test(l)).join());
  console.log("forget", sh(exe, ["forget", "--write", root, "--keep", path.join(root, ".git")]), sh("icacls", [path.join(root, "sub\\old")]).replace(/\s+/g, " "));
  try { fs.rmSync(base, { recursive: true }); console.log("removed"); } catch (e) { console.log("rm failed", e.message); console.log(sh("cmd", ["/c", "rd", "/s", "/q", base])); }
}
