/** The skills that the agent can use: a list in Settings, and a picker for the message. */
import type { SkillInfo } from "../../shared/protocol.ts";
import { fill, h } from "../lib/dom.ts";
import { errorText, rpc } from "../lib/rpc.ts";
import { label } from "../lib/visible.ts";
import { openPicker } from "../parts/picker.ts";
import { toast, toastError } from "../parts/toast.ts";

const whose = (skill: SkillInfo): string => (skill.from === "project" ? "This folder" : "Yours");

export function skillsSection(): HTMLElement {
  const list = h("ul", { class: "mcp-list" });
  const none = h("p", null, "Looking\u2026");
  rpc.call("project.skills", {}).then((skills) => {
    none.hidden = skills.length > 0;
    none.textContent = "No skills yet.";
    fill(list, skills.map((skill) => h("li", { class: "mcp-server skill" },
      h("div", { class: "mcp-head" }, h("strong", null, label(skill.name)), h("span", { class: "mcp-state" }, whose(skill))),
      skill.description ? h("p", null, label(skill.description)) : null,
      h("code", { class: "path" }, label(skill.path)))));
  }, (error: unknown) => { none.textContent = errorText(error); });
  return h("section", { class: "settings-section" },
    h("h3", null, "Skills"),
    h("p", null, "Instructions for a kind of task, which the agent reads when one fits, or when you begin a message with ", h("code", null, "/name"),
      ". A skill is a folder with a file ", h("code", null, "SKILL.md"), ". Yours are in ", h("code", null, ".agents/skills"), " or ", h("code", null, ".claude/skills"),
      " in your home folder, and work everywhere. The same folders in a project count when you trust it."),
    h("p", { class: "hint-text" }, "A skill gives the agent no permission. It can still tell it to do harm, so read one from the internet before you add it."),
    none, list);
}

/** Lets the person choose, and hands over "/name ". */
export async function pickSkill(use: (text: string) => void, quiet = false): Promise<void> {
  let skills: SkillInfo[];
  try {
    skills = await rpc.call("project.skills", {});
  } catch (error) {
    return quiet ? undefined : toastError(error);
  }
  if (!skills.length) {
    if (!quiet) toast("There are no skills yet. Settings says where to put them.");
    return;
  }
  openPicker({
    label: "Use a skill", placeholder: "Name of a skill", empty: "No skill matches that.",
    find: (query) => skills.filter((skill) => `${skill.name} ${skill.description}`.toLowerCase().includes(query.trim().toLowerCase())).map((skill) => ({
      content: [h("span", null, label(skill.name)), h("small", null, label(skill.description || whose(skill)))],
      run: () => use(`/${skill.name} `),
    })),
  });
}
