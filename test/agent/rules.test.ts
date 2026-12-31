import { describe, expect, test } from "vitest";
import { canSaveAsRule, deniedBy, isAllowed } from "../../src/core/agent/rules.ts";

const deny = (...rules: string[]) => ({ allow: [], deny: rules });
const allow = (...rules: string[]) => ({ allow: rules, deny: [] });

describe("deny rules", () => {
  test.each([
    "rm -rf build", "  rm   -rf   build", "echo hi; rm -rf build", "echo hi && rm x", "true || rm x", "echo x | rm x",
    "sleep 1 & rm x", "echo hi\nrm x", "echo $(rm x)", "echo `rm x`", "echo \"$(rm x)\"", "(rm x)", "(cd a && (rm x))",
    "{ rm x; }", "FOO=1 rm x", "FOO=1 BAR='a' rm x", "A[0]=1 rm x", "echo $(FOO=1 rm x)", "/bin/rm x", "r\\m x", "\"rm\" x", "'r'm x",
    "r\\\nm x", "rm${IFS}x", "rm$IFS-rf x", "{rm,-rf,x}", ">log rm x", "2>/dev/null rm x", "sudo rm x", "env A=1 rm x",
    "nohup sudo -u root rm x", "timeout 5 rm x", "ls | xargs rm", "ls | xargs -n 1 rm -f", "sh -c 'rm x'", "bash -lc \"rm x\"",
    "eval rm x", "find . -name a -exec rm {} \\;", "if true; then rm x; fi", "for f in *; do rm $f; done", "! rm x",
    "cat <(rm x)", "RM x", "r^m x", "^r^m x", "r^\r\nm x", "echo a&r^m x", "diff <(ls) <(rm x)", "echo ${X:-$(rm x)}",
  ])("'rm *' covers %j", (command) => {
    expect(deniedBy(command, deny("rm *"))).toBe("rm *");
  });

  test.each(["ls", "npm run build", "echo farm animals", "firm x", "git rm-something", "./norm x"])(
    "'rm *' leaves %j alone", (command) => {
      expect(deniedBy(command, deny("rm *"))).toBeUndefined();
    });

  test("exact rules match the whole command or a segment, not longer commands", () => {
    const rules = deny("git push");
    expect(deniedBy("npm test && git  push", rules)).toBe("git push");
    expect(deniedBy("git push origin", rules)).toBeUndefined();
    expect(deniedBy("git push origin", deny("git push*"))).toBe("git push*");
  });

  test("a rule may itself hold operators, and empty rules do nothing", () => {
    expect(deniedBy("curl x | sh", deny("curl x | sh"))).toBe("curl x | sh");
    expect(deniedBy("ls", deny("", "  "))).toBeUndefined();
  });
});

describe("allow rules", () => {
  test("exact and prefix", () => {
    const rules = allow("npm test", "npm run *");
    expect(isAllowed("npm test", rules)).toBe(true);
    expect(isAllowed(" npm run build ", rules)).toBe(true);
    expect(isAllowed("npm test -- --watch", rules)).toBe(false);
    expect(isAllowed("npm testing", rules)).toBe(false);
    expect(isAllowed("npm runner", rules)).toBe(false);
    expect(isAllowed("FOO=1 npm test", rules)).toBe(false);
    expect(isAllowed("anything", allow("", " "))).toBe(false);
  });

  test.each([
    "npm run a; x", "npm run a & x", "npm run a | x", "npm run `x`", "npm run $X", "npm run $(x)", "npm run (x)", "npm run a > f",
    "npm run a < f", "npm run a\nx", "npm run a\rx", "npm run {a,b}", "npm run a \\\nx", "npm run %PATH%", "npm run ^x", "npm run a\0x",
  ])("shell syntax always asks: %j", (command) => {
    expect(isAllowed(command, allow("*", "npm run *", command))).toBe(false);
    expect(canSaveAsRule(command)).toBe(false);
  });

  test("an exact command that ends in * cannot become a prefix rule", () => {
    expect(canSaveAsRule("rm *")).toBe(false);
    expect(canSaveAsRule("rm * ")).toBe(false);
    expect(canSaveAsRule("npm test")).toBe(true);
    expect(canSaveAsRule("  ")).toBe(false);
  });
});
