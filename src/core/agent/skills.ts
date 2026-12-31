/**
 * Skills: instructions for a kind of task, in a folder with a SKILL.md, as other
 * agents use them too. The person's own are in their home folder. Those of a
 * project count only when it is trusted, like its AGENTS.md.
 */
import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { CoreError, type SkillInfo } from "../../shared/protocol.ts";
import { holdsPrivateKey, isSecretFile } from "../../shared/secret-files.ts";
import { isInside } from "../workspace/paths.ts";

const PROJECT_DIRS = [".agents/skills", ".claude/skills"];
const NAME = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;
const MAX_SKILLS = 100;
const MAX_DESCRIPTION = 1_024;
const MAX_TEXT = 60_000;
const MAX_LISTED = 100;
const MAX_DEPTH = 4;

export interface Skill extends SkillInfo {
  /** Its folder, without links. */
  dir: string;
}

export interface SkillPlaces {
  /** Folders of the person, the most important first. */
  personal: readonly string[];
  /** The root of a trusted project, or null. */
  project: string | null;
}

/** In a fixed order. Of two with one name the person's own counts, so that a project cannot pass for it. */
export async function findSkills({ personal, project }: SkillPlaces): Promise<Skill[]> {
  const found = new Map<string, Skill>();
  const look = async (parent: string, from: Skill["from"]): Promise<void> => {
    const names = await readdir(parent).catch(() => [] as string[]);
    for (const folder of names.sort()) {
      if (folder.startsWith(".") || found.size >= MAX_SKILLS) continue;
      const skill = await readSkill(path.join(parent, folder), folder, from, project);
      if (skill && !found.has(skill.name.toLowerCase())) found.set(skill.name.toLowerCase(), skill);
    }
  };
  for (const dir of personal) await look(dir, "personal");
  if (project) for (const dir of PROJECT_DIRS) await look(path.join(project, dir), "project");
  return [...found.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

async function readSkill(folder: string, folderName: string, from: Skill["from"], project: string | null): Promise<Skill | null> {
  try {
    const dir = await realpath(folder);
    // A link must not bring in something from outside the project under its name.
    if (from === "project" && !isInside(project!, dir)) return null;
    const { text } = await readInside(dir, "SKILL.md");
    const { name, description } = frontMatter(text).fields;
    const known = name && NAME.test(name) ? name : folderName;
    if (!NAME.test(known)) return null;
    return { name: known, description: (description ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_DESCRIPTION).toWellFormed(), from, path: path.join(folder, "SKILL.md"), dir };
  } catch {
    return null;
  }
}

/** Reads a file of the skill, and nothing that a path or a link outside of its folder leads to. */
async function readInside(dir: string, file: string): Promise<{ text: string; cut: boolean }> {
  const missing = (): CoreError => new CoreError("not-found", `This skill has no file ${file}.`);
  const target = path.resolve(dir, file);
  if (file.includes("\0") || !isInside(dir, target)) throw missing();
  const real = await realpath(target).catch(() => { throw missing(); });
  if (!isInside(dir, real) || !(await lstat(real)).isFile()) throw missing();
  if (isSecretFile(target) || isSecretFile(real)) throw new CoreError("failed", `${file} may hold passwords or keys, so it is not read as part of a skill.`);
  const handle = await open(real, "r");
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(MAX_TEXT * 4), 0, MAX_TEXT * 4, 0);
    const bytes = buffer.subarray(0, bytesRead);
    if (bytes.includes(0)) throw new CoreError("failed", `${file} is not a text file. Its full path is ${real}.`);
    const text = bytes.toString("utf8").replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
    if (holdsPrivateKey(text)) throw new CoreError("failed", `${file} holds a private key, so it is not read as part of a skill.`);
    return { text: text.slice(0, MAX_TEXT).toWellFormed(), cut: text.length > MAX_TEXT };
  } finally {
    await handle.close();
  }
}

/** The part of YAML that skills use for their name and description. */
export function frontMatter(text: string): { fields: Record<string, string>; body: string } {
  const lines = text.split("\n");
  const end = lines[0]?.trimEnd() === "---" ? lines.findIndex((line, i) => i > 0 && line.trimEnd() === "---") : -1;
  if (end < 0) return { fields: {}, body: text };
  const fields: Record<string, string> = {};
  let key = "";
  for (const line of lines.slice(1, end)) {
    const start = /^([A-Za-z][\w-]*):(?:\s+(.*))?$/.exec(line);
    if (start) {
      key = start[1]!.toLowerCase();
      const value = (start[2] ?? "").trim();
      fields[key] = /^[|>][+-]?$/.test(value) ? "" : value;
    } else if (key && /^\s/.test(line)) {
      fields[key] = `${fields[key]} ${line.trim()}`.trim();
    }
  }
  for (const [name, value] of Object.entries(fields)) {
    const quoted = /^(["'])(.*)\1$/.exec(value);
    if (quoted) fields[name] = quoted[1] === "'" ? quoted[2]!.replaceAll("''", "'") : quoted[2]!.replace(/\\(["\\])/g, "$1");
  }
  return { fields, body: lines.slice(end + 1).join("\n") };
}

/** What the model gets when it uses a skill, or reads one of its files. */
export async function skillText(skill: Skill, file?: string): Promise<string> {
  const { text, cut } = await readInside(skill.dir, file ?? "SKILL.md");
  const shown = `${(file ? text : frontMatter(text).body).trim()}${cut ? "\n[... cut ...]" : ""}`;
  if (file) return shown || "(empty file)";
  const files = await filesOf(skill.dir);
  return [
    `Skill ${skill.name}, from ${skill.from === "project" ? "this project" : "the person's own skills"}. Its folder is ${skill.dir}`,
    shown,
    files.length > 0 ? `Other files of this skill, to read with use_skill and \`file\` when they are needed: ${files.join(", ")}` : "",
  ].filter(Boolean).join("\n\n");
}

async function filesOf(dir: string): Promise<string[]> {
  const files: string[] = [];
  const visit = async (base: string, depth: number): Promise<void> => {
    const entries = await readdir(path.join(dir, base), { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (files.length >= MAX_LISTED) return;
      const file = base ? `${base}/${entry.name}` : entry.name;
      if (entry.name.startsWith(".") || entry.name === "node_modules" || file === "SKILL.md" || isSecretFile(file)) continue;
      if (entry.isDirectory() && depth < MAX_DEPTH) await visit(file, depth + 1);
      else if (entry.isFile()) files.push(file);
    }
  };
  await visit("", 0);
  return files;
}
