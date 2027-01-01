/** What the model can call, and the calls that only read. */
import path from "node:path";
import { z } from "zod";
import type { Workspace } from "../interfaces.ts";
import { CoreError } from "../../shared/protocol.ts";
import type { ToolSpec } from "../providers/types.ts";
import { isSecretFile } from "../../shared/secret-files.ts";
import { MAX_TIMEOUT_S, DEFAULT_TIMEOUT_S } from "./command.ts";

const MAX_OUTPUT = 60_000;
const MAX_LINE = 2_000;
const MAX_HELPERS = 4;

const filePath = z.string().min(1).describe("Path relative to the project folder, with forward slashes");

const outsideSandbox = z.boolean().optional()
  .describe("Only when a khula-note says that there is a sandbox and the command cannot work in it: run it without, which the person has to approve each time. Say in the reason what it needs");

const SCHEMAS = {
  read_file: z.object({
    path: filePath,
    start_line: z.number().int().min(1).optional().describe("First line to read, counting from 1"),
    end_line: z.number().int().min(1).optional().describe("Last line to read"),
  }),
  list_dir: z.object({
    path: z.string().default(".").describe("Folder relative to the project folder; \".\" is the project folder"),
  }),
  search_text: z.object({
    query: z.string().min(1),
    regex: z.boolean().optional().describe("Treat the query as a regular expression"),
    case_sensitive: z.boolean().optional(),
  }),
  find_files: z.object({ query: z.string().describe("Part of a file name or path; letters may be skipped") }),
  write_file: z.object({ path: filePath, content: z.string().describe("The complete new content") }),
  edit_file: z.object({
    path: filePath,
    old_text: z.string().min(1).describe("Text in the file now, copied exactly and occurring once"),
    new_text: z.string().describe("Text to put in its place"),
  }),
  run_command: z.object({
    command: z.string().min(1).describe("Shell command, run in the project folder without a terminal or input"),
    reason: z.string().describe("One short sentence for the person who approves it: what this is for"),
    timeout_seconds: z.number().positive().max(MAX_TIMEOUT_S).optional()
      .describe(`Default ${DEFAULT_TIMEOUT_S}`),
    outside_sandbox: outsideSandbox,
  }),
  start_process: z.object({
    command: z.string().min(1).describe("Shell command that keeps running, such as a development server or a watcher"),
    reason: z.string().describe("One short sentence for the person who approves it: what this is for"),
    outside_sandbox: outsideSandbox,
  }),
  read_process: z.object({
    process: z.string().describe("The id that start_process returned"),
    wait_seconds: z.number().min(0).max(60).optional().describe("How long to wait for new output. Default 5"),
  }),
  stop_process: z.object({ process: z.string().describe("The id that start_process returned") }),
  check_file: z.object({ path: filePath }),
  read_web_page: z.object({
    url: z.string().min(1).describe("Full address, starting with https://"),
    reason: z.string().describe("One short sentence for the person who approves it: what you look for there"),
    start: z.number().int().min(0).optional().describe("Where to go on in a long page: the number that the last reading gave"),
  }),
  ask_helpers: z.object({
    tasks: z.array(z.object({
      title: z.string().min(1).max(80).describe("A few words for the person, who follows along"),
      task: z.string().min(1).max(20_000).describe("All that the helper must know: the question, where to look and what to report. It sees nothing of this conversation"),
    })).min(1).max(MAX_HELPERS),
  }),
  use_skill: z.object({
    name: z.string().min(1).describe("Name of the skill, as listed"),
    file: z.string().min(1).optional().describe("Another file of the skill, relative to its folder. Left out: its instructions"),
  }),
  propose_plan: z.object({
    plan: z.string().min(1).describe("The plan in Markdown: what changes in which files, how it is checked, open questions"),
  }),
};

const DESCRIPTIONS: Record<ToolName, string> = {
  read_file: "Read a text file. Each line comes with its number and a tab in front, which are not part of the file. Long files are cut; use start_line and end_line to read on. For a file that usually holds passwords or keys, such as .env, the person is asked first.",
  list_dir: "List the files and folders in one folder.",
  search_text: "Search the content of all project files. Returns path:line: text.",
  find_files: "Find files by name or path.",
  write_file: "Create a file, or replace all of its content. For a change to part of a file use edit_file.",
  edit_file: "Replace one piece of text in a file. Fails if the text is missing or occurs more than once.",
  run_command: "Run a shell command such as a build or a test. Everything it starts is ended when it returns, so it cannot leave a server running: use start_process for that. Long output is cut in the middle.",
  start_process: "Start a command that keeps running, and return its id and first output. It ends when you or the person stop it, or when Khula closes. Stop it when the task no longer needs it. Asks the person like run_command.",
  read_process: "Read what a process has written since you last read it, and whether it still runs.",
  stop_process: "Stop a process that you started, with everything it started.",
  check_file: "List the errors that the editor's language support finds in one TypeScript, JavaScript or Python file. Runs no command. Useful for the files that use something you changed.",
  read_web_page: "Read one page on the internet as text, such as the documentation of a library. Asks the person, who sees the address. It cannot sign in, fill in a form, run scripts or reach this computer or its network. Never put anything from the project or the conversation into the address, except public names such as that of a library.",
  ask_helpers: `Give up to ${MAX_HELPERS} helpers a task each. They work at the same time, each in a conversation of its own, and you get their reports. A helper can only read: files, searches and check_file. Use it for separate questions that each need much reading, such as how two parts of a large project work. For one file or a quick search, look yourself: every helper costs model requests.`,
  use_skill: "Read the instructions of one of the listed skills, or another file of it.",
  propose_plan: "In plan mode, present the plan for approval. If it is approved, editing becomes possible.",
};

export type ToolName = keyof typeof SCHEMAS;
export type ToolInput = {
  [K in ToolName]: { name: K; input: z.output<(typeof SCHEMAS)[K]> };
}[ToolName];

export function toolSpecs(withPlan: boolean, withSkills = false): ToolSpec[] {
  return (Object.keys(SCHEMAS) as ToolName[])
    .filter((name) => (withPlan || name !== "propose_plan") && (withSkills || name !== "use_skill"))
    .map((name) => {
      const { $schema: _, ...schema } = z.toJSONSchema(SCHEMAS[name], { io: "input" });
      return { name, description: DESCRIPTIONS[name], schema };
    });
}

export function parseTool(name: string, input: unknown): ToolInput {
  if (name.startsWith("mcp__")) {
    throw new CoreError("bad-request", `The tool "${name}" is not available now: its MCP server is not connected, or was changed or removed.`);
  }
  if (!Object.hasOwn(SCHEMAS, name)) {
    throw new CoreError("bad-request", `There is no tool "${name}". Tools: ${Object.keys(SCHEMAS).join(", ")}.`);
  }
  const parsed = SCHEMAS[name as ToolName].safeParse(input);
  if (!parsed.success) {
    throw new CoreError("bad-request", `The input for ${name} is not valid:\n${z.prettifyError(parsed.error)}`);
  }
  return { name, input: parsed.data } as ToolInput;
}

const titles = (tasks: unknown): string => (Array.isArray(tasks) ? tasks : [])
  .map((task: unknown) => String((task as { title?: unknown } | null)?.title ?? "")).filter(Boolean).join("; ");

/** One line for people. Works on unchecked input too. */
export function toolTitle(name: string, input: unknown): string {
  const raw = (input ?? {}) as Record<string, unknown>;
  const field = (key: string) => (typeof raw[key] === "string" ? raw[key] : "");
  const title = {
    read_file: `Read ${field("path")}`,
    list_dir: `List ${field("path") || "."}`,
    search_text: `Search for "${field("query")}"`,
    find_files: `Find files matching "${field("query")}"`,
    write_file: `Write ${field("path")}`,
    edit_file: `Edit ${field("path")}`,
    run_command: `Run ${field("command")}`,
    start_process: `Start ${field("command")}`,
    read_process: `Read the output of ${field("process")}`,
    stop_process: `Stop ${field("process")}`,
    check_file: `Check ${field("path")}`,
    read_web_page: `Read ${field("url")}`,
    use_skill: `Use the skill ${field("name")}${field("file") ? `: ${field("file")}` : ""}`,
    ask_helpers: `Ask helpers: ${titles(raw.tasks)}`,
    propose_plan: "Propose a plan",
  }[name] ?? `Unknown tool ${name}`;
  const line = title.replace(/\s+/g, " ").trim();
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

export interface ReadResult {
  output: string;
  /** Files whose content is in the output. */
  files: string[];
}

type ReadTool = Extract<ToolInput, { name: "list_dir" | "search_text" | "find_files" }>;

export async function runReadTool(tool: ReadTool, workspace: Workspace): Promise<ReadResult> {
  switch (tool.name) {
    case "list_dir": {
      const { relative } = await workspace.resolve(tool.input.path || ".");
      const entries = await workspace.list(relative);
      const names = entries.map((e) => (e.type === "dir" ? `${e.name}/` : e.name));
      return { output: cap(names.join("\n")) || "(empty folder)", files: [] };
    }
    case "search_text": {
      const { query, regex, case_sensitive } = tool.input;
      const found = await workspace.searchText({
        query,
        ...(regex === undefined ? {} : { regex }),
        ...(case_sensitive === undefined ? {} : { caseSensitive: case_sensitive }),
        limit: 200,
        skipSecrets: true,
      });
      const matches = found.matches.filter((match) => !isSecretFile(path.join(workspace.root, match.path)));
      const left = found.skipped
        ? `[Not searched: ${found.skipped} file(s) that usually hold passwords or keys. read_file can ask the person for one of them.]`
        : "";
      if (matches.length === 0) return { output: `No matches.${left ? `\n${left}` : ""}`, files: [] };
      const lines = matches.map((m) => `${m.path}:${m.line}: ${m.text.trimEnd().slice(0, 300)}`);
      if (found.truncated) lines.push("[There are more matches. Narrow the search.]");
      if (left) lines.push(left);
      return { output: cap(lines.join("\n")), files: [...new Set(matches.map((m) => m.path))] };
    }
    case "find_files": {
      const files = await workspace.searchFiles(tool.input.query, 100);
      return { output: files.join("\n") || "No files found.", files: [] };
    }
  }
}

export function numbered(content: string, start = 1, end = Infinity): string {
  if (content === "") return "(empty file)";
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (start > lines.length) throw new CoreError("bad-request", `The file has only ${lines.length} lines.`);
  if (end < start) throw new CoreError("bad-request", "end_line is before start_line.");
  const last = Math.min(end, lines.length);
  let out = "";
  for (let n = start; n <= last; n++) {
    const line = lines[n - 1]!.replace(/\r$/, "");
    const shown = line.length > MAX_LINE
      ? `${line.slice(0, MAX_LINE)} [... ${line.length - MAX_LINE} more characters in this line]`
      : line;
    const next = `${n}\t${shown}\n`;
    if (out.length + next.length > MAX_OUTPUT) {
      return `${out}[Cut at line ${n - 1} of ${lines.length}. Read on with start_line ${n}.]`;
    }
    out += next;
  }
  if (last < lines.length) out += `[Lines ${start} to ${last} of ${lines.length}.]`;
  return out;
}

function cap(text: string): string {
  return text.length <= MAX_OUTPUT ? text : `${text.slice(0, MAX_OUTPUT)}\n[... cut ...]`;
}
