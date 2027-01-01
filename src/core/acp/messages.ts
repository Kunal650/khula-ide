/** What an outside agent may send, as far as Khula uses it. Everything else in a message is ignored. */
import { z } from "zod";

const some = <T extends z.ZodType>(schema: T) => schema.nullish().catch(undefined);
/** Drops what does not fit, as the protocol asks for. */
const listOf = <T extends z.ZodType>(schema: T) => z.array(z.unknown()).nullish().catch(undefined)
  .transform((items) => items?.flatMap((item) => { const read = schema.safeParse(item); return read.success ? [read.data as z.output<T>] : []; }));

export const initializeSchema = z.object({
  protocolVersion: z.number(),
  agentCapabilities: some(z.object({
    loadSession: some(z.boolean()),
    promptCapabilities: some(z.object({ image: some(z.boolean()) })),
    sessionCapabilities: some(z.object({ resume: some(z.object({})) })),
  })),
  authMethods: listOf(z.object({ id: z.string().min(1).max(1000), name: z.string().max(1000), description: some(z.string()), type: some(z.string()) })),
});
export type Initialized = z.infer<typeof initializeSchema>;

export const modesSchema = z.object({
  modes: some(z.object({
    currentModeId: z.string().max(1000),
    availableModes: listOf(z.object({ id: z.string().max(1000), name: z.string(), description: some(z.string()) })),
  })),
});

const blockSchema = z.object({
  type: z.string(),
  text: some(z.string()),
  uri: some(z.string()),
  resource: some(z.object({ uri: some(z.string()), text: some(z.string()) })),
});
export type Block = z.infer<typeof blockSchema>;

const contentSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("content"), content: blockSchema }),
  z.object({ type: z.literal("diff"), path: z.string().max(4096), oldText: z.string().nullish(), newText: z.string() }),
  z.object({ type: z.literal("terminal"), terminalId: z.string() }),
]);
export type ToolContent = z.infer<typeof contentSchema>;

export const toolCallSchema = z.object({
  toolCallId: z.string().min(1).max(1000),
  title: some(z.string()),
  kind: some(z.string().max(100)),
  status: some(z.enum(["pending", "in_progress", "completed", "failed"])),
  content: listOf(contentSchema),
  locations: listOf(z.object({ path: z.string().max(4096) })),
  rawInput: z.unknown().optional(),
  rawOutput: z.unknown().optional(),
});
export type ToolCallInfo = z.infer<typeof toolCallSchema>;

const chunk = { messageId: some(z.string()), content: blockSchema };
export const updateSchema = z.discriminatedUnion("sessionUpdate", [
  z.object({ sessionUpdate: z.literal("agent_message_chunk"), ...chunk }),
  toolCallSchema.extend({ sessionUpdate: z.literal("tool_call") }),
  toolCallSchema.extend({ sessionUpdate: z.literal("tool_call_update") }),
  z.object({ sessionUpdate: z.literal("plan"), entries: z.array(z.object({ content: z.string(), status: some(z.string()) })).max(200) }),
  z.object({ sessionUpdate: z.literal("current_mode_update"), currentModeId: z.string().max(1000) }),
  z.object({ sessionUpdate: z.literal("usage_update"), cost: some(z.object({ amount: z.number().min(0), currency: z.string() })) }),
]);
export const notificationSchema = z.object({ sessionId: z.string(), update: z.unknown().optional() });

export const permissionSchema = z.object({
  toolCall: toolCallSchema,
  options: z.array(z.object({
    optionId: z.string().min(1).max(1000), name: z.string(), kind: z.enum(["allow_once", "allow_always", "reject_once", "reject_always"]).catch("allow_once"),
  })).max(50),
});
export const readSchema = z.object({ path: z.string().min(1).max(4096), line: z.number().int().min(0).nullish(), limit: z.number().int().min(0).nullish() });
export const writeSchema = z.object({ path: z.string().min(1).max(4096), content: z.string() });
export const terminalSchema = z.object({
  command: z.string().min(1).max(100_000),
  args: z.array(z.string()).max(1_000).nullish(),
  env: z.array(z.object({ name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), value: z.string() })).max(200).nullish(),
  cwd: z.string().max(4096).nullish(),
  outputByteLimit: z.number().min(0).nullish(),
});
export const terminalIdSchema = z.object({ terminalId: z.string() });
