/** Questions in the terminal. Nothing counts as a yes except a clear yes to the question on the screen. */
import type { PermissionReply, PermissionRequest } from "../shared/protocol.ts";
import { exact, shown, warnings } from "./text.ts";

export interface Question {
  /** What the person has to see, line by line. */
  lines: string[];
  prompt: string;
  /** Whether "a" is an answer. */
  always: boolean;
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
        ...warnings(request.command),
      ],
      prompt: "y = once, a = always this command, n = no", always: true,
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
    case "spending": return {
      lines: [`Go on spending? This session has cost about ${money(request.spentUsd)}, and your limit is ${money(request.limitUsd)}. If you go on, the agent asks again after another ${money(request.limitUsd)}.`],
      prompt: "y = go on, n = stop", always: false,
    };
  }
}

/** Anything else than a clear yes is a no, and goes to the agent as the reason. */
export function replyFrom(line: string, always: boolean): PermissionReply {
  const answer = line.trim();
  if (/^(y|yes)$/i.test(answer)) return { decision: "allow" };
  if (always && /^(a|always)$/i.test(answer)) return { decision: "allow-always" };
  if (/^(n|no|a|always)?$/i.test(answer)) return { decision: "deny" };
  return { decision: "deny", feedback: answer };
}
