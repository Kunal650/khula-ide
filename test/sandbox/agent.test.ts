/** What the agent's commands may do when the person turned the sandbox on. */
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { questionFor } from "../../src/cli/ask.ts";
import { sandboxStatus } from "../../src/core/sandbox/index.ts";
import { madeInSandbox, watchForGit } from "../../src/core/sandbox/new-git.ts";
import { call, calls, type Harness, harness } from "../agent/helpers.ts";

const command = (text: string, more = {}) => call("run_command", { command: text, reason: "test", ...more });
const status = await sandboxStatus();
const usable = status.problem === null;
const boxed = async (network = false): Promise<Harness> => {
  const h = await harness();
  h.project.sandbox = { on: true, network };
  return h;
};
const outputs = (h: Harness) => h.provider.results.map((result) => result.output);

describe("commands with the sandbox on", () => {
  test("the card says where it runs", async () => {
    const h = await boxed();
    h.provider.steps.push(calls(command("node --version")));
    const request = await h.runUntilAsked();
    expect(request).toMatchObject({ kind: "command", sandbox: { network: !status.closesNetwork, hidesSecrets: status.hidesSecrets } });
    expect(questionFor(request).lines.join("\n")).toContain("In the sandbox");
    await h.reply(request, { decision: "allow" });
    await h.idle();
    // Without a sandbox on this computer nothing runs.
    expect(outputs(h)[0]).toMatch(usable ? /v\d+[\s\S]*Exit code 0/ : /sandbox is not available, so the command did not run/);
  });

  test("an allow rule does not let a command out of it, and \"always\" makes no rule", async () => {
    const h = await boxed();
    h.project.rules.allow.push("node --version");
    h.provider.steps.push(calls(command("node --version", { outside_sandbox: true })));
    const request = await h.runUntilAsked();
    expect(request).toMatchObject({ sandbox: "outside" });
    expect(questionFor(request)).toMatchObject({ always: false });
    h.project.rules.allow.length = 0;
    await h.reply(request, { decision: "allow-always" });
    await h.idle();
    expect(outputs(h)[0]).toContain("Exit code 0");
    expect(h.project.rules.allow).toEqual([]);
  });

  test("a deny rule counts outside too", async () => {
    const h = await boxed();
    h.project.rules.deny.push("node *");
    h.provider.steps.push(calls(command("node --version", { outside_sandbox: true })));
    await h.run();
    expect(outputs(h)[0]).toContain("deny");
  });

  test("a setting that changes during the question stops the command", async () => {
    for (const before of [true, false]) {
      const h = await harness();
      h.project.sandbox = { on: before, network: false };
      h.provider.steps.push(calls(command("node -e \"fs.writeFileSync('ran','')\"")));
      const request = await h.runUntilAsked();
      h.project.sandbox = { on: !before, network: false };
      await h.reply(request, { decision: "allow" });
      await h.idle();
      expect(outputs(h)[0]).toContain("changed the sandbox setting");
      expect(existsSync(path.join(h.project.root, "ran"))).toBe(false);
    }
  });

  test("the agent is told when it begins and ends", async () => {
    const h = await boxed();
    await h.run("one");
    expect(JSON.stringify(h.provider.last.messages.at(-1))).toContain("Your commands run in a sandbox");
    await h.run("two");
    expect(JSON.stringify(h.provider.last.messages.at(-1))).not.toContain("sandbox");
    h.project.sandbox = { on: false, network: false };
    await h.run("three");
    expect(JSON.stringify(h.provider.last.messages.at(-1))).toContain("There is no sandbox any more");
  });

  test.runIf(usable)("a repository made in it is not used", async () => {
    const h = await boxed();
    h.project.rules.allow.push("git init -q .");
    h.provider.steps.push(calls(command("git init -q .")));
    await h.run();
    expect(existsSync(path.join(h.project.root, ".git"))).toBe(false);
    expect(madeInSandbox(h.project.root)).toBe(false);
    if (process.platform !== "darwin") expect(outputs(h)[0]).toMatch(/renamed to git-from-sandbox-/);
  });

  test("a new repository is not used while any command still runs", async () => {
    const h = await harness();
    const { root } = h.project;
    const [first, second] = [watchForGit(root), watchForGit(root)];
    await h.write(".git/config", "");
    expect(madeInSandbox(root)).toBe(true);
    expect(await first()).toBeNull();
    expect(await first()).toBeNull();
    expect(madeInSandbox(root)).toBe(true);
    expect(await second()).toMatch(/^git-from-sandbox-/);
    expect(madeInSandbox(root)).toBe(false);
  });
});
