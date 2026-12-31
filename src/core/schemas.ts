import { z } from "zod";
import type { Method, Methods, ModelConfig, PermissionRules } from "../shared/protocol.ts";

const none = z.object({});
const filePath = z.string().max(4096);
const id = z.string().min(1).max(200);
const text = z.string().max(2_000_000);
const provider = z.enum(["anthropic", "openai-compatible"]);
const size = z.int().min(1).max(1000);
const paths = z.array(filePath).min(1).max(100_000);
const pattern = z.string().trim().min(1).max(1000);

export const rulesSchema: z.ZodType<PermissionRules> = z.object({
  allow: z.array(pattern).max(1000),
  deny: z.array(pattern).max(1000),
});

export const modelConfigSchema: z.ZodType<ModelConfig> = z.object({
  provider,
  model: z.string().trim().min(1).max(200),
  baseUrl: z.url({ protocol: /^https?$/ }).max(2000).optional(),
  contextLimit: z.int().min(1000).max(100_000_000).optional(),
});

/** What a client may send. Everything is checked here, before any handler runs. */
export const paramSchemas: { [K in Method]: z.ZodType<Methods[K][0]> } = {
  "project.get": none,
  "project.open": z.object({ root: z.string().min(1).max(4096) }),
  "project.trust": z.object({ trusted: z.boolean() }),
  "project.setRules": rulesSchema,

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
  "search.files": z.object({ query: z.string().max(1000) }),

  "git.status": none,
  "git.diff": z.object({ path: filePath, staged: z.boolean() }),
  "git.stage": z.object({ paths }),
  "git.unstage": z.object({ paths }),
  "git.commit": z.object({ message: z.string().max(100_000) }),

  "terminal.create": z.object({ cols: size, rows: size }),
  "terminal.write": z.object({ id, data: text }),
  "terminal.resize": z.object({ id, cols: size, rows: size }),
  "terminal.close": z.object({ id }),

  "settings.get": none,
  "settings.setModel": modelConfigSchema,
  // Visible ASCII only: the key ends up in an HTTP header.
  "settings.setKey": z.object({ provider, key: z.string().trim().max(2000).regex(/^[\x21-\x7e]*$/, "The key contains invalid characters.") }),

  "session.list": z.object({ query: z.string().max(1000).optional() }),
  "session.create": none,
  "session.open": z.object({ id }),
  "session.delete": z.object({ id }),
  "session.setMode": z.object({ id, mode: z.enum(["ask", "plan", "auto-edit"]) }),
  "session.send": z.object({ id, text }),
  "session.stop": z.object({ id }),
  "session.reply": z.object({
    id,
    requestId: id,
    reply: z.object({
      decision: z.enum(["allow", "allow-always", "deny"]),
      acceptedHunks: z.array(z.int().min(0)).max(100_000).optional(),
      feedback: text.optional(),
    }),
  }),
  "session.undo": z.object({ id }),
  "session.activity": z.object({ id }),
};
