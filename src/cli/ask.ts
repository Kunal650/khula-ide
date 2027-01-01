/** Questions in the terminal. Nothing counts as a yes except a clear yes to the question on the screen. */
import type { AgentOption, PermissionReply, PermissionRequest } from "../shared/protocol.ts";
import { sandboxText } from "../shared/sandbox.ts";
import { exact, shown, warnings } from "./text.ts";

export interface Question {
  /** What the person has to see, line by line. */
  lines: string[];
  prompt: string;
  /** Whether "a" is an answer. */
  always: boolean;
  /** Each has a number, which is the answer that picks it. */
  options?: AgentOption[];
}

const indent = (text: string): string[] => text.split("\n").map((line) => `    ${line}`);
const money = (amount: number): string => `$${amount.toFixed(2)}`;

export function questionFor(request: PermissionRequest): Question {
  switch (request.kind) {
    case "command": return {
      lines: [
        request.keepsRunning ? "Start this and keep it running? It ends when Khula ends." : "Run this command?",
        ...indent(exact(request.command)),
        ...(request.reason ? [`The agent's reason: ${shown(request.reason)}`] : []),
        ...(request.sandbox ? [sandboxText(request.sandbox)] : []),
        ...warnings(request.command),
      ],
      ...(request.sandbox === "outside" ? { prompt: "y = once, n = no", always: false } : { prompt: "y = once, a = always this command, n = no", always: true }),
    };
    case "edit": return {
      lines: [
        `${request.isNewFile ? "Create" : "Change"} this file? ${exact(request.path)}`,
        ...request.hunks.flatMap((hunk) => [`  Line ${hunk.newStart}`, ...hunk.lines.map((line) => `  ${line.slice(0, 1)} ${exact(line.slice(1))}`)]),
        ...(request.hunks.length === 0 ? ["  The file will be empty."] : []),
        ...warnings([request.path, ...request.hunks.flatMap((hunk) => hunk.lines.filter((line) => line.startsWith("+")).map((line) => line.slice(1)))].join("\n")),
      ],
      prompt: "y = apply, a = apply this and all later edits, n = no", always: true,
    };
    case "plan": return {
      lines: ["Approve this plan?", ...indent(exact(request.plan)), ...warnings(request.plan)],
      prompt: "y = approve, n = no", always: false,
    };
    case "read": return {
      lines: [
        `Let the agent read this file? ${exact(request.path)}`,
        `${request.reason === "name" ? "Files with this name usually hold passwords or keys." : "This file holds a private key."} Its content would be sent to ${shown(request.server)}.`,
        ...warnings(request.path),
      ],
      prompt: "y = once, n = no", always: false,
    };
    case "web": {
      const plain = request.url.startsWith("http://");
      return {
        lines: [
          "Read this web page?", ...indent(exact(request.url)),
          `The whole address is sent to ${shown(request.host)}, without cookies.${plain ? " The connection is not encrypted." : ""}`,
          ...(request.reason ? [`The agent's reason: ${shown(request.reason)}`] : []),
          ...warnings(request.url),
        ],
        prompt: plain ? "y = once, n = no" : "y = once, a = always this site, n = no", always: !plain,
      };
    }
    case "mcp": {
      const input = JSON.stringify(request.input ?? {}, null, 2);
      return {
        lines: [
          `Use the tool ${exact(request.tool)} of the MCP server ${exact(request.server)}?`,
          request.description ? `The server says: ${shown(request.description)}` : "The server does not say what this tool does.",
          "This input is sent to the server:", ...indent(exact(input)),
          ...warnings(`${request.tool}\n${input}`),
        ],
        prompt: "y = once, a = always this tool, n = no", always: true,
      };
    }
    case "agent": {
      const { agent, about, title, command, fromTitle, changes, input, options } = request;
      const lines = about === "sign-in"
        ? [`Sign in to ${shown(agent)}?`, ...indent(exact(title)), "The agent does this by itself. It may open a page in your browser."]
        : [
          `${shown(agent)} wants to do this by itself: ${exact(title)}`,
          ...(command === undefined ? [] : indent(exact(command))),
          ...changes.flatMap((change) => [
            `  ${change.isNewFile ? "New file" : "Change"}: ${exact(change.path)}${change.outside ? " (not a file of this project)" : ""}`,
            ...change.hunks.flatMap((hunk) => hunk.lines.map((line) => `  ${line.slice(0, 1)} ${exact(line.slice(1))}`)),
          ]),
          ...(input && changes.length === 0 ? ["More that it says:", ...indent(exact(input))] : []),
          ...(fromTitle ? ["The agent gives this only as a title. A long command can be just described here, and then your deny rules cannot see it."] : []),
          "Khula shows what the agent says. It cannot check what the agent then does.",
        ];
      return {
        lines: [
          ...lines,
          ...options.map((option, i) => `  ${i + 1} = ${shown(option.label)}${option.always ? " (it will not ask again for the like)" : ""}`),
          ...warnings([title, command ?? "", input, ...changes.flatMap((change) => [change.path, ...change.hunks.flatMap((hunk) => hunk.lines.filter((line) => line.startsWith("+")))])].join("\n")),
        ],
        prompt: "a number = allow it that way, n = no", always: false, options,
      };
    }
    case "spending": return {
      lines: [`Go on spending? This session has cost about ${money(request.spentUsd)}, and your limit is ${money(request.limitUsd)}. If you go on, the agent asks again after another ${money(request.limitUsd)}.`],
      prompt: "y = go on, n = stop", always: false,
    };
  }
}

/** Anything else than a clear yes is a no, and goes to the agent as the reason. */
export function replyFrom(line: string, { always, options }: Pick<Question, "always" | "options">): PermissionReply {
  const answer = line.trim();
  if (options) {
    const once = options.filter((option) => !option.always);
    // A yes is clear only when there is one way to allow it just this time.
    const option = /^\d{1,2}$/.test(answer) ? options[Number(answer) - 1] : /^(y|yes)$/i.test(answer) && once.length === 1 ? once[0] : undefined;
    if (option) return { decision: "allow", option: option.id };
    return /^(n|no|y|yes|\d*)$/i.test(answer) ? { decision: "deny" } : { decision: "deny", feedback: answer };
  }
  if (/^(y|yes)$/i.test(answer)) return { decision: "allow" };
  if (always && /^(a|always)$/i.test(answer)) return { decision: "allow-always" };
  if (/^(n|no|a|always)?$/i.test(answer)) return { decision: "deny" };
  return { decision: "deny", feedback: answer };
}
