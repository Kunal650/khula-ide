/**
 * Which commands the user's rules deny or allow.
 *
 * Deny rules are a guard rail, not a sandbox: they look at the text of the
 * command, so a script that a command starts can still do anything. They err
 * on the side of refusing. Allow rules err on the side of asking.
 *
 * Rules that start with "mcp:" are about MCP tools and nothing else, and the
 * tools of MCP servers are covered by no other rule.
 */
import type { PermissionRules } from "../../shared/protocol.ts";

/** Anything that could chain, substitute, redirect or hide a second command. */
const META = /[;&|`$()<>{}\\^%\u0000-\u0008\u000a-\u001f\u007f\u0085\u2028\u2029]/;

/** Commands that run another command given as their arguments. */
const WRAPPERS = new Set([
  "sudo", "doas", "env", "command", "builtin", "exec", "nohup", "time", "nice", "ionice", "timeout",
  "xargs", "setsid", "stdbuf", "eval", "sh", "bash", "zsh", "dash", "ksh", "fish", "busybox", "watch",
  "if", "then", "elif", "else", "while", "until", "do", "!", "coproc", "unbuffer", "strace", "script", "su",
  "npx", "bunx", "pnpx", "parallel", "chroot", "cmd", "powershell", "pwsh",
]);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;

function hasMeta(command: string): boolean {
  return META.test(command);
}

const isMcpRule = (rule: string): boolean => /^\s*mcp:/i.test(rule);

/** Whether "always allow" may store this command as an exact rule. */
export function canSaveAsRule(command: string): boolean {
  const text = command.trim();
  // A trailing "*" would turn the exact command into a prefix rule.
  // A command such as "mcp:x/y" would become a rule about an MCP tool.
  return text !== "" && !hasMeta(text) && !text.endsWith("*") && !isMcpRule(text);
}

export function isAllowed(command: string, rules: PermissionRules): boolean {
  const text = command.trim();
  if (!text || hasMeta(text)) return false;
  return rules.allow.some((rule) => !isMcpRule(rule) && matches(text, rule.trim()));
}

/** The deny rule that covers this command, if any. */
export function deniedBy(command: string, rules: PermissionRules): string | undefined {
  const active = rules.deny.filter((rule) => rule.trim() && !isMcpRule(rule));
  if (active.length === 0) return undefined;
  // cmd.exe on Windows drops "^", so that d^el runs del.
  const readings = command.includes("^") ? [command, command.replace(/\^(\r?\n)?/g, "")] : [command];
  const forms = readings.flatMap((reading) => [...commandForms(reading)]).map((form) => form.toLowerCase());
  return active.find((rule) => {
    const pattern = squeeze(rule).toLowerCase();
    return forms.some((form) => matches(form, pattern) || `${form} *` === pattern);
  });
}

function matches(command: string, pattern: string): boolean {
  if (!pattern) return false;
  return pattern.endsWith("*") ? command.startsWith(pattern.slice(0, -1)) : command === pattern;
}

function squeeze(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/** Every reading of the command that a deny rule is held against. */
function commandForms(command: string): Set<string> {
  const forms = new Set<string>();
  const joined = command.replace(/\\\r?\n/g, "").replace(/\$(IFS\b|\{IFS[^}]*\})/g, " ");
  forms.add(squeeze(joined));
  // Quotes are ignored when splitting, so text inside quotes counts as well:
  // `sh -c "a; b"` and "$(b)" do run it.
  for (const segment of joined.split(/[;&|`(){}<>\r\n]|\$(?=\()/)) {
    addSegment(segment, forms);
  }
  // `{` and `<` can also sit inside a single word, as in {rm,-rf,x} or >x rm.
  for (const segment of joined.split(/[;&|`()\r\n]|\$(?=\()/)) {
    const words = segment.replace(/\{([^{}]*)\}/g, (_, list: string) => list.replaceAll(",", " "));
    addSegment(words, forms);
    addSegment(words.replace(/\d*(&>>?|>>?\|?|<{1,3}|<>)\s*[^\s<>]+/g, " "), forms);
  }
  return forms;
}

function addSegment(segment: string, forms: Set<string>): void {
  forms.add(squeeze(segment));
  let words = segment.split(/\s+/).map(unquote).filter(Boolean);
  while (words[0] && ASSIGNMENT.test(words[0])) words = words.slice(1);
  if (words.length === 0) return;
  addWords(words, forms);
  words.forEach((word, i) => {
    if (/^-(exec|execdir|ok|okdir)$/.test(word)) addWords(words.slice(i + 1), forms);
  });
  if (WRAPPERS.has(baseName(words[0]!))) {
    for (let i = 1; i < words.length; i++) addWords(words.slice(i), forms);
  }
}

function addWords(words: string[], forms: Set<string>): void {
  if (words.length === 0) return;
  forms.add(words.join(" "));
  forms.add([baseName(words[0]!), ...words.slice(1)].join(" "));
}

/** r\m, "rm" and 'r'm all run rm. */
function unquote(word: string): string {
  return word.replace(/\$?["']/g, "").replace(/\\(.)/g, "$1");
}

function baseName(word: string): string {
  return word.replace(/^.*[\\/]/, "").replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
}

// ------------------------------------------------------------------- MCP tools

/**
 * The allow rule for exactly this tool, or null if there can be none. Names
 * come from the server: a tool called "*" would allow all of its tools, and
 * one with a line break would become two rules when the list is edited.
 */
export function mcpRule(server: string, tool: string): string | null {
  return /^[a-z0-9_-]+$/.test(server) && /^[A-Za-z0-9_./-]{1,128}$/.test(tool) ? `mcp:${server}/${tool}` : null;
}

/** Only "mcp:server/tool", letter by letter, and "mcp:server/*". */
export function isMcpAllowed(server: string, tool: string, rules: PermissionRules): boolean {
  return rules.allow.some((rule) => {
    const pattern = rule.trim();
    return pattern === `mcp:${server}/*` || (pattern === mcpRule(server, tool));
  });
}

/** The deny rule that covers this tool, if any. Also takes "mcp:server", "mcp:*" and "mcp:server/get*". */
export function mcpDeniedBy(server: string, tool: string, rules: PermissionRules): string | undefined {
  const name = squeeze(`mcp:${server}/${tool}`).toLowerCase();
  return rules.deny.filter(isMcpRule).find((rule) => {
    const pattern = squeeze(rule).toLowerCase().replace(/^mcp:\s*/, "mcp:");
    return matches(name, pattern) || pattern === `mcp:${server}` || pattern === "mcp:*/*" || pattern === "mcp:" ||
      (pattern.startsWith("mcp:*/") && matches(name, `mcp:${server}/${pattern.slice(6)}`));
  });
}
