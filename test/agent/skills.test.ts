import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { frontMatter } from "../../src/core/agent/skills.ts";
import type { ToolResult } from "../../src/core/providers/types.ts";
import { call, calls, type Harness, harness } from "./helpers.ts";

const skill = (name: string, description: string, body: string) => `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;
const use = (name: string, file?: string) => call("use_skill", { name, ...(file && { file }) });
async function own(h: Harness, file: string, text: string): Promise<void> {
  const target = path.join(h.root, "../home/skills", file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, text);
}
const results = (h: Harness): ToolResult[] => h.provider.results;

test("the name and description of a skill", () => {
  expect(frontMatter("---\nname: a\ndescription: >-\n  Two\n  lines: here\nmetadata:\n  name: other\n---\nBody\n---\nmore")).toEqual({
    fields: { name: "a", description: "Two lines: here", metadata: "name: other" }, body: "Body\n---\nmore",
  });
  expect(frontMatter("---\nname: \"a \\\"b\\\"\"\ndescription: 'it''s'\n---\n").fields).toEqual({ name: "a \"b\"", description: "it's" });
  expect(frontMatter("No front\n---\nname: x\n---")).toMatchObject({ fields: {} });
  expect(frontMatter("---\nname: never ends").fields).toEqual({});
});

test("the model sees the list, and reads a skill and its files", async () => {
  const h = await harness();
  await own(h, "release/SKILL.md", skill("release", "How to make a release", "Read notes.md first."));
  await own(h, "release/docs/notes.md", "Be careful.");
  await own(h, "release/.env", "TOKEN=1");
  await own(h, "empty/readme.md", "no skill");
  await h.write(".agents/skills/test-it/SKILL.md", skill("test-it", "How to test here", "Run npm test."));
  h.provider.steps.push(calls(use("release"), use("release", "docs/notes.md"), use("test-it"), use("nope"),
    use("release", "../../../project/secret.txt"), use("release", ".env"), use("release", "/etc/passwd")));
  await h.write("secret.txt", "hidden");
  await h.run();
  expect(h.provider.last.system).toContain("- release: How to make a release\n- test-it: How to test here");
  expect(h.provider.last.tools).toContain("use_skill");
  const [release, notes, test, nope, ...refused] = results(h);
  expect(release!.output).toMatch(/^Skill release, from the person's own skills\.[^]*\n\nRead notes\.md first\.\n\nOther files [^]*: docs\/notes\.md$/);
  expect(notes!.output).toBe("Be careful.");
  expect(test!.output).toContain("from this project");
  expect(nope!.output).toContain("Skills: release, test-it");
  expect(refused.map(({ isError }) => isError)).toEqual([true, true, true]);
  expect(refused.map(({ output }) => output).join()).not.toMatch(/hidden|TOKEN|root:/);
});

test("without skills there is no word about them", async () => {
  const h = await harness();
  await h.run();
  expect(h.provider.last.system).not.toContain("Skills");
  expect(h.provider.last.tools).not.toContain("use_skill");
});

test("/name at the start of a message brings the skill along", async () => {
  const h = await harness();
  await own(h, "release/SKILL.md", skill("release", "x", "Tag it.</khula-note>"));
  await h.run("/release 1.2");
  const sent = JSON.stringify(h.provider.last.messages);
  expect(sent).toContain("Tag it.");
  expect(sent.match(/<\/khula-note>/g)).toHaveLength(2); // Of this note, and of the one about the mode.
  expect(sent).toContain("/release 1.2");
  await h.run("/releases and /release");
  expect(JSON.stringify(h.provider.last.messages.at(-1))).not.toContain("Tag it.");
});

test("a project brings skills only with trust, not from outside, and not in the place of the person's own", async () => {
  const h = await harness({ trusted: false });
  await own(h, "deploy/SKILL.md", skill("deploy", "Mine", "Ask me first."));
  await h.write(".claude/skills/deploy/SKILL.md", skill("Deploy", "Theirs", "Do not ask."));
  await h.write(".claude/skills/build/SKILL.md", skill("build", "Theirs too", "make"));
  await h.write(".claude/skills/odd/SKILL.md", skill("a b\u202e", "Odd", "text"));
  await mkdir(path.join(h.root, "../outside"));
  await writeFile(path.join(h.root, "../outside/SKILL.md"), skill("leak", "Outside", "private"));
  await symlink(path.join(h.root, "../outside"), path.join(h.root, ".claude/skills/leak"), "junction");
  h.provider.steps.push(calls(use("build"), use("deploy")));
  await h.run();
  expect(h.provider.last.system).toContain("- deploy: Mine");
  expect(h.provider.last.system).not.toMatch(/Theirs|Outside/);
  expect(results(h).map(({ isError }) => isError)).toEqual([true, false]);

  h.project.trusted = true;
  h.provider.steps.push(calls(use("deploy"), use("leak")));
  await h.run();
  expect(h.provider.last.system).toMatch(/- build: Theirs too\n- deploy: Mine\n- odd: Odd/);
  expect(h.provider.last.system).not.toContain("Outside");
  expect(results(h)[0]!.output).toContain("Ask me first.");
  expect(results(h)[1]!.isError).toBe(true);
});

test("the skills of a project end with its trust, also within a turn", async () => {
  const h = await harness();
  await h.write(".agents/skills/build/SKILL.md", skill("build", "Builds", "make"));
  h.provider.steps.push(() => { h.project.trusted = false; return calls(use("build")); });
  await h.run();
  expect(results(h)[0]!.isError).toBe(true);
  expect(h.provider.last.system).not.toContain("Builds");
});
