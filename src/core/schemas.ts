import { z } from "zod";
import type { EditHook, LanguageServerConfig, Limits, McpServerConfig, Method, Methods, ModelConfig, OutsideAgentConfig, PermissionRules, SandboxChoice } from "../shared/protocol.ts";
import { splitCommand } from "./agent/hooks.ts";
import { BUILT_IN_EXTENSIONS } from "./lsp/languages.ts";

const none = z.object({});
const filePath = z.string().max(4096);
const id = z.string().min(1).max(200);
const text = z.string().max(2_000_000);
/** Only a full id: any other text could be an option or an expression for Git. */
const commit = z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/, "Not the id of a commit.");
const provider = z.enum(["anthropic", "openai-compatible"]);
const size = z.int().min(1).max(1000);
const paths = z.array(filePath).min(1).max(100_000);
/** A file open in an editor: at most what fs.read gives, and some typing. */
const document = z.string().max(10_000_000);
const place = z.int().min(1).max(100_000_000);
const position = z.object({ line: place, column: place });
const range = z.object({ start: position, end: position });
const pattern = z.string().trim().min(1).max(1000);

export const rulesSchema: z.ZodType<PermissionRules> = z.object({
  allow: z.array(pattern).max(1000),
  deny: z.array(pattern).max(1000),
});

const oneLine = z.string().trim().min(1).max(1000).refine((value) => !/[\0\r\n]/.test(value), "It must be one line.");
export const hooksSchema: z.ZodType<EditHook[]> = z.array(z.object({
  files: oneLine,
  command: oneLine.refine((value) => splitCommand(value) !== null, "Give a program and its arguments. Each quote needs an end."),
})).max(20);

export const sandboxSchema: z.ZodType<SandboxChoice> = z.object({ on: z.boolean(), network: z.boolean() });

const baseUrl = z.url({ protocol: /^https?$/ }).max(2000).optional();
export const modelConfigSchema: z.ZodType<ModelConfig> = z.object({
  provider,
  model: z.string().trim().min(1).max(200),
  baseUrl,
  contextLimit: z.int().min(1000).max(100_000_000).optional(),
});

const days = z.int().min(1).max(3650);
export const limitsSchema: z.ZodType<Limits> = z.object({ spendUsd: z.number().min(0.01).max(100_000).nullable(), keepDays: days.nullable() });

const serverName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, "Use 1 to 32 lowercase letters, digits, \"-\" and \"_\", starting with a letter or digit.");
const noNul = (value: string): boolean => !value.includes("\0");

/** Plain HTTP would show the secrets to the network, so it is for this computer only. */
function isSafeUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const { protocol, hostname, username, password } = new URL(value);
  const local = hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname);
  return !username && !password && (protocol === "https:" || (protocol === "http:" && local));
}

/** Headers that the MCP client or HTTP itself sets. */
const RESERVED_HEADER = /^(mcp-.*|host|connection|content-.*|accept|transfer-encoding|te|trailer|upgrade|keep-alive|expect|last-event-id)$/i;

/** By name it is looked up on the PATH. A relative path would be one in the open project, which must not provide the program. */
const program = z.string().trim().min(1, "Give the program to run.").max(4096).refine(noNul, "The program contains an invalid character.")
  .refine((value) => !/[\\/]/.test(value) || /^([\\/]|[A-Za-z]:[\\/])/.test(value), "Give the name of a program on your PATH, or its full path.");
const programArgs = z.array(z.string().max(10_000).refine(noNul, "An argument contains an invalid character.")).max(200);

export const languageServersSchema: z.ZodType<LanguageServerConfig[]> = z.array(z.object({
  name: z.string().trim().regex(/^[A-Za-z][A-Za-z0-9 +#._-]{0,31}$/, "Use a name of up to 32 letters, digits and spaces that starts with a letter.")
    .refine((name) => !/^(typescript|python|constructor)$/i.test(name), "This name is taken by Khula itself."),
  extensions: z.array(z.string().trim().toLowerCase().regex(/^\.[a-z0-9_+-]{1,16}$/, "Write file endings such as .go or .rs.")
    .refine((one) => !BUILT_IN_EXTENSIONS.has(one), "TypeScript, JavaScript and Python files have a language server already.")).min(1, "Give at least one file ending.").max(30),
  command: program,
  args: programArgs,
})).max(30)
  .refine((all) => new Set(all.map(({ name }) => name.toLowerCase())).size === all.length, "Two language servers have the same name.")
  .refine((all) => new Set(all.flatMap(({ extensions }) => extensions)).size === all.flatMap(({ extensions }) => extensions).length, "Two language servers have the same file ending.");

const variableName = z.string().max(200).regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Not a valid name for an environment variable.");
const agentName = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,31}$/, "Use a name of up to 32 letters, digits and spaces that starts with a letter or digit.");
export const outsideAgentSchema: z.ZodType<OutsideAgentConfig> = z.object({
  name: agentName, command: program, args: programArgs, secretNames: z.array(variableName).max(50),
  env: z.record(variableName, z.string().max(20_000).refine(noNul, "A variable contains an invalid character.")).refine((env) => Object.keys(env).length <= 50, "That are too many variables."),
}).refine(({ secretNames, env }) => {
  const names = [...secretNames, ...Object.keys(env)].map((name) => name.toLowerCase());
  return new Set(names).size === names.length;
}, "Two variables have the same name.");

export const mcpServerSchema: z.ZodType<McpServerConfig> = z.discriminatedUnion("transport", [
  z.object({
    name: serverName,
    enabled: z.boolean(),
    secretNames: z.array(variableName).max(50),
    transport: z.literal("stdio"),
    command: program,
    args: programArgs,
  }),
  z.object({
    name: serverName,
    enabled: z.boolean(),
    secretNames: z.array(z.string().max(200).regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/, "Not a valid name for a header.")
      .refine((name) => !RESERVED_HEADER.test(name), "Khula sets this header itself.")).max(50),
    transport: z.literal("http"),
    url: z.string().trim().max(4000).refine(isSafeUrl, "Use an address that starts with https://, or http://localhost for this computer, without a user name or password in it."),
  }),
]).refine(
  ({ secretNames }) => new Set(secretNames.map((name) => name.toLowerCase())).size === secretNames.length,
  "Two secrets have the same name.");

/** What a client may send. Everything is checked here, before any handler runs. */
export const paramSchemas: { [K in Method]: z.ZodType<Methods[K][0]> } = {
  "project.get": none,
  "project.open": z.object({ root: z.string().min(1).max(4096) }),
  "project.sample": none,
  "project.recent": none,
  "project.forgetRecent": z.object({ root: z.string().min(1).max(4096) }),
  "project.trust": z.object({ trusted: z.boolean() }),
  "project.setRules": rulesSchema,
  "project.setHooks": hooksSchema,
  "project.sandbox": none,
  "project.setSandbox": sandboxSchema,
  "project.skills": none,

  "fs.list": z.object({ path: filePath }),
  "fs.read": z.object({ path: filePath }),
  "fs.write": z.object({ path: filePath, content: z.string(), baseVersion: z.string().max(200).optional() }),
  "fs.create": z.object({ path: filePath, type: z.enum(["file", "dir"]) }),
  "fs.rename": z.object({ from: filePath, to: filePath }),
  "fs.delete": z.object({ path: filePath }),

  "search.text": z.object({
    query: z.string().max(10_000),
    regex: z.boolean().optional(),
    caseSensitive: z.boolean().optional(),
  }),
  "search.replace": z.object({ query: z.string().max(10_000), regex: z.boolean().optional(), caseSensitive: z.boolean().optional(), replacement: z.string().max(10_000) }),
  "edits.apply": z.object({
    files: z.array(z.object({
      path: filePath, version: z.string().max(200), edits: z.array(z.object({ range, newText: text })).min(1).max(20_000),
    })).min(1).max(20_000),
  }),
  "search.files": z.object({ query: z.string().max(1000) }),

  "git.status": none,
  "git.diff": z.object({ path: filePath, staged: z.boolean() }),
  "git.stage": z.object({ paths }),
  "git.unstage": z.object({ paths }),
  "git.commit": z.object({ message: z.string().max(100_000) }),
  "git.init": none,
  "git.branches": none,
  "git.switch": z.object({ name: z.string().min(1).max(250), create: z.boolean() }),
  "git.push": none,
  "git.pull": z.object({ merge: z.boolean().optional() }),
  "git.log": z.object({ path: filePath.optional(), skip: z.int().min(0).max(10_000_000).optional() }),
  "git.show": z.object({ id: commit }),
  "git.commitDiff": z.object({ id: commit, path: filePath }),
  "git.take": z.object({ path: filePath, side: z.enum(["current", "incoming"]) }),
  "git.continue": none,
  "git.abort": none,
  "git.discard": z.object({ paths }),

  "terminal.create": z.object({ cols: size, rows: size }),
  "terminal.write": z.object({ id, data: text }),
  "terminal.resize": z.object({ id, cols: size, rows: size }),
  "terminal.close": z.object({ id }),

  "mcp.list": none,
  "mcp.save": z.object({
    config: mcpServerSchema,
    secrets: z.record(z.string().max(200), z.string().max(100_000).refine(noNul, "A value contains an invalid character.")).optional(),
  }).superRefine(({ config, secrets = {} }, issues) => {
    for (const [name, value] of Object.entries(secrets)) {
      // Never the value: this message is shown.
      if (!config.secretNames.includes(name)) issues.addIssue({ code: "custom", message: `${name} is not among the names of the secrets.` });
      else if (config.transport === "http" && !/^([\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?)?$/.test(value)) {
        issues.addIssue({ code: "custom", message: `The value of ${name} contains characters that a header cannot hold.` });
      }
    }
  }),
  "mcp.remove": z.object({ name: serverName }),
  "mcp.reconnect": z.object({ name: serverName }),
  "mcp.signIn": z.object({ name: serverName }),
  "mcp.signOut": z.object({ name: serverName }),

  "lsp.open": z.object({ path: filePath, content: document }),
  "lsp.change": z.object({ path: filePath, content: document }),
  "lsp.close": z.object({ path: filePath }),
  "lsp.completion": z.object({ path: filePath, position, trigger: z.string().max(10).optional() }),
  "lsp.hover": z.object({ path: filePath, position }),
  "lsp.definition": z.object({ path: filePath, position }),
  "lsp.references": z.object({ path: filePath, position }),
  "lsp.signature": z.object({ path: filePath, position }),
  "lsp.rename": z.object({ path: filePath, position, newName: z.string().min(1).max(500) }),
  "lsp.format": z.object({ path: filePath, content: document, tabSize: z.int().min(1).max(16), insertSpaces: z.boolean() }),
  "lsp.status": none,

  "draft.save": z.object({ path: filePath, content: document, version: z.string().max(200) }),
  "draft.drop": z.object({ path: filePath }),
  "draft.list": none,

  "window.load": none,
  "window.save": z.object({
    key: z.string().min(1).max(5000),
    value: z.unknown().refine((value) => (JSON.stringify(value) ?? "").length <= 100_000, "That is too much to remember."),
  }),

  "settings.get": none,
  "settings.setModel": modelConfigSchema,
  "settings.forgetModel": modelConfigSchema,
  "settings.checkModel": modelConfigSchema,
  "settings.setLimits": limitsSchema,
  "settings.setLanguageServers": languageServersSchema,
  "settings.saveAgent": z.object({
    config: outsideAgentSchema,
    secrets: z.record(z.string().max(200), z.string().max(100_000).refine(noNul, "A value contains an invalid character.")).optional(),
  }).superRefine(({ config, secrets = {} }, issues) => {
    for (const name of Object.keys(secrets)) {
      if (!config.secretNames.includes(name)) issues.addIssue({ code: "custom", message: `${name} is not among the names of the secrets.` });
    }
  }),
  "settings.removeAgent": z.object({ name: agentName }),
  "settings.countOld": z.object({ days }),
  "settings.models": z.object({ provider, baseUrl }),
  // Visible ASCII only: the key ends up in an HTTP header.
  "settings.setKey": z.object({ provider, baseUrl, key: z.string().trim().max(2000).regex(/^[\x21-\x7e]*$/, "The key contains invalid characters.") }),

  "session.list": z.object({ query: z.string().max(1000).optional() }),
  "session.create": z.object({ agent: agentName.optional() }),
  "session.open": z.object({ id }),
  "session.delete": z.object({ id }),
  "session.setMode": z.object({ id, mode: z.enum(["ask", "plan", "auto-edit"]) }),
  "session.send": z.object({
    id, text,
    // Six of the largest still fit into one message of the socket.
    images: z.array(z.object({ type: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]), data: z.base64().max(5_000_000) })).max(6).optional(),
    files: z.array(z.object({ name: z.string().min(1).max(300), text: z.string().max(400_000) })).max(6).optional(),
  }),
  "session.stopProcess": z.object({ id, process: z.string().max(20) }),
  "session.image": z.object({ id, image: id }),
  "session.stop": z.object({ id }),
  "session.reply": z.object({
    id,
    requestId: id,
    reply: z.object({
      decision: z.enum(["allow", "allow-always", "deny"]),
      acceptedHunks: z.array(z.int().min(0)).max(100_000).optional(),
      feedback: text.optional(),
      option: z.string().max(1000).optional(),
    }),
  }),
  "session.undo": z.object({ id, scope: z.enum(["last", "all"]) }),
  "session.activity": z.object({ id }),
};
