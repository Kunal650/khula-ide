/** Offers the tools of MCP servers to the model in a form that every vendor accepts. */
import { createHash } from "node:crypto";
import type { McpTool } from "../interfaces.ts";
import type { ToolSpec } from "../providers/types.ts";

/** Some vendors refuse a request with more than 128 tools; Khula's own need a few. */
const MAX_OFFERED = 110;
/** The shortest limits among the vendors. */
const MAX_NAME = 64;
const MAX_DESCRIPTION = 1_024;
const PROPERTY = /^[a-zA-Z0-9_.-]{1,64}$/;
const MAX_SCHEMA = 20_000;
const MAX_DEPTH = 12;

export interface McpOffer {
  specs: ToolSpec[];
  /** From the name the model uses to the tool it means. */
  tools: Map<string, McpTool>;
  /** What was left out and why, for the person. "" if nothing was. */
  left: string;
}

export function offerMcpTools(all: McpTool[]): McpOffer {
  const specs: ToolSpec[] = [];
  const tools = new Map<string, McpTool>();
  const unusable: string[] = [];
  let tooMany = 0;
  // In a fixed order: the same tools must give the same request, or nothing is cached.
  for (const tool of all.toSorted((a, b) => compare(a.server, b.server) || compare(a.name, b.name))) {
    if (specs.length >= MAX_OFFERED) {
      tooMany++;
      continue;
    }
    const schema = inputSchema(tool.schema);
    const name = [offeredName(tool, false), offeredName(tool, true)].find((candidate) => !tools.has(candidate));
    if (!schema || !name) {
      unusable.push(`${tool.server}/${tool.name}`);
      continue;
    }
    tools.set(name, tool);
    const description = `Tool of the MCP server "${tool.server}". ${tool.description}`.trim();
    specs.push({ name, description: description.slice(0, MAX_DESCRIPTION).toWellFormed(), schema });
  }
  const left = [
    unusable.length > 0 ? `These MCP tools cannot be offered to the model because their input is described in a way it does not accept: ${list(unusable)}.` : "",
    tooMany > 0 ? `${tooMany} more MCP tools were left out: a model can be offered at most ${MAX_OFFERED}. Turn off servers you do not need.` : "",
  ];
  return { specs, tools, left: left.filter(Boolean).join(" ") };
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function list(names: string[]): string {
  const shown = names.slice(0, 10).map((name) => name.replace(/\s+/g, " ").slice(0, 80)).join(", ");
  return names.length > 10 ? `${shown} and ${names.length - 10} more` : shown;
}

/** With a hash whenever the plain name is not exactly the server's and the tool's. */
function offeredName({ server, name }: McpTool, hashed: boolean): string {
  const plain = `mcp__${server}__${name}`;
  const clean = plain.replace(/[^a-zA-Z0-9_-]/g, "_");
  if (!hashed && clean === plain && plain.length <= MAX_NAME) return plain;
  const hash = createHash("sha256").update(JSON.stringify([server, name])).digest("hex").slice(0, 8);
  return `${clean.slice(0, MAX_NAME - 9)}_${hash}`;
}

// --------------------------------------------------------------------- schemas

type Schema = Record<string, unknown>;

const TYPES = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);
const COUNTS = ["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"];
const NUMBERS = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"];
const UNIONS = ["anyOf", "oneOf", "allOf"];

const isObject = (value: unknown): value is Schema => typeof value === "object" && value !== null && !Array.isArray(value);
const isPrimitive = (value: unknown): boolean =>
  value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)) || (typeof value === "string" && value.isWellFormed());

/** The tool needs a property that the model cannot be told about. */
class Unusable extends Error {}

/**
 * Builds a new schema from the parts of the server's that are known to be fine.
 * One schema that a vendor rejects would make the whole request fail, so what
 * is odd is left out; the server still checks the input itself.
 */
export function inputSchema(source: Schema): Schema | null {
  try {
    const defs = definitions(source);
    // An object type is needed at the top, without a choice between several.
    const top = flatten(source, defs, 0);
    const known = new Set(Object.keys(defs));
    const { type: _, ...rest } = clean({ ...top, type: "object" }, known, 0);
    const schema: Schema = { type: "object", properties: {}, ...rest };
    const cleaned = Object.entries(defs).map(([name, def]) => [name, clean(def, known, 1)] as const);
    // Only when used: some vendors stumble over them.
    if (JSON.stringify(schema).includes('"$ref"')) schema["$defs"] = Object.fromEntries(cleaned);
    return JSON.stringify(schema).length <= MAX_SCHEMA ? schema : null;
  } catch (error) {
    if (error instanceof Unusable || error instanceof RangeError) return null;
    throw error;
  }
}

function definitions(source: Schema): Record<string, unknown> {
  const all = { ...(isObject(source["definitions"]) ? source["definitions"] : {}), ...(isObject(source["$defs"]) ? source["$defs"] : {}) };
  return Object.fromEntries(Object.entries(all).filter(([name]) => PROPERTY.test(name)));
}

function refName(ref: unknown): string | undefined {
  return typeof ref === "string" ? /^#\/(?:\$defs|definitions)\/([^/]+)$/.exec(ref)?.[1] : undefined;
}

/** Joins a $ref and the branches of a choice at the top into one object. */
function flatten(source: Schema, defs: Record<string, unknown>, depth: number): Schema {
  if (depth > MAX_DEPTH) return source;
  const { $ref, anyOf, oneOf, allOf, ...own } = source;
  const name = refName($ref);
  const parts: { schema: Schema; always: boolean }[] = [];
  const target = name !== undefined && Object.hasOwn(defs, name) ? defs[name] : undefined;
  if (isObject(target)) parts.push({ schema: target, always: true });
  for (const [branches, always] of [[allOf, true], [anyOf, false], [oneOf, false]] as const) {
    if (Array.isArray(branches)) parts.push(...branches.slice(0, 50).filter(isObject).map((schema) => ({ schema, always })));
  }
  const properties: [string, unknown][] = [];
  const required: unknown[] = Array.isArray(own["required"]) ? [...own["required"]] : [];
  for (const { schema, always } of parts) {
    const flat = flatten(schema, defs, depth + 1);
    if (isObject(flat["properties"])) properties.push(...Object.entries(flat["properties"]));
    if (always && Array.isArray(flat["required"])) required.push(...flat["required"]);
  }
  if (parts.length > 0) {
    // These would speak only about the properties next to them.
    delete own["additionalProperties"];
  }
  if (isObject(own["properties"])) properties.push(...Object.entries(own["properties"]));
  return { ...own, properties: Object.fromEntries(properties), required };
}

function clean(source: unknown, defs: Set<string>, depth: number): Schema {
  if (!isObject(source) || depth > MAX_DEPTH) return {};
  const out: Schema = {};
  if (typeof source["description"] === "string") out["description"] = source["description"].slice(0, 1_000).toWellFormed();
  if ("$ref" in source) {
    const name = refName(source["$ref"]);
    // Without the target, anything is allowed there.
    return name !== undefined && defs.has(name) ? { $ref: `#/$defs/${name}` } : out;
  }
  const { type } = source;
  const types = (Array.isArray(type) ? [...new Set(type)] : [type]).filter((t): t is string => typeof t === "string" && TYPES.has(t));
  if (types.length > 0) out["type"] = types.length === 1 ? types[0] : types;

  if (isObject(source["properties"])) {
    const required = new Set(Array.isArray(source["required"]) ? source["required"] : []);
    const entries = Object.entries(source["properties"]).filter(([name]) => {
      if (PROPERTY.test(name)) return true;
      if (required.has(name)) throw new Unusable();
      return false;
    });
    out["properties"] = Object.fromEntries(entries.map(([name, value]) => [name, clean(value, defs, depth + 1)]));
    const kept = entries.map(([name]) => name).filter((name) => required.has(name));
    if (kept.length > 0) out["required"] = kept;
  }
  const { additionalProperties: extra, items, const: only } = source;
  if (typeof extra === "boolean") out["additionalProperties"] = extra;
  else if (isObject(extra)) out["additionalProperties"] = clean(extra, defs, depth + 1);
  if (isObject(items)) out["items"] = clean(items, defs, depth + 1);
  else if (types.includes("array")) out["items"] = {}; // Several vendors insist on it.

  for (const key of UNIONS) {
    const branches = source[key];
    if (depth > 0 && Array.isArray(branches) && branches.length > 0 && branches.length <= 50 && branches.every(isObject)) {
      out[key] = branches.map((branch) => clean(branch, defs, depth + 1));
    }
  }
  if (Array.isArray(source["enum"])) {
    const values = [...new Set(source["enum"])].filter(isPrimitive);
    if (values.length > 0 && values.length <= 250) out["enum"] = values;
  } else if ("const" in source && isPrimitive(only)) out["enum"] = [only];
  if ("default" in source && isPrimitive(source["default"])) out["default"] = source["default"];
  for (const key of COUNTS) if (Number.isSafeInteger(source[key]) && (source[key] as number) >= 0) out[key] = source[key];
  for (const key of NUMBERS) if (Number.isFinite(source[key])) out[key] = source[key];
  return out;
}
