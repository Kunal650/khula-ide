/** Turns what a server sends into short, plain text. All of it is untrusted. */
import type { CallToolResult, ContentBlock } from "@modelcontextprotocol/client";
import { HeadTail } from "../agent/command.ts";

/** One line without control characters, for messages. */
export function oneLine(text: string, max = 300): string {
  // eslint-disable-next-line no-control-regex
  const line = text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, " ").trim().toWellFormed();
  return line.length > max ? `${line.slice(0, max)}…`.toWellFormed() : line;
}

/** The result for the model: its text, and a line for each thing that is not text. */
export function resultText(result: CallToolResult, redact: (text: string) => string): string {
  const parts = result.content.map(blockText);
  if (parts.length === 0 && result.structuredContent !== undefined) {
    parts.push(JSON.stringify(result.structuredContent, null, 2));
  }
  const capped = new HeadTail();
  capped.add(redact(parts.join("\n\n")));
  return capped.toString().toWellFormed();
}

function blockText(block: ContentBlock): string {
  switch (block.type) {
    case "text": return block.text;
    case "image": return `[Image, ${oneLine(block.mimeType, 80)}, ${size(block.data)}. Khula cannot show it to you.]`;
    case "audio": return `[Audio, ${oneLine(block.mimeType, 80)}, ${size(block.data)}. Khula cannot play it to you.]`;
    case "resource_link": return `[Resource "${oneLine(block.name)}" at ${oneLine(block.uri, 1000)}, not loaded]`;
    case "resource": {
      const { resource } = block;
      const uri = oneLine(resource.uri, 1000);
      return "text" in resource
        ? `[Resource ${uri}]\n${resource.text}`
        : `[Resource ${uri}, ${oneLine(resource.mimeType ?? "binary", 80)}, ${size(resource.blob)}, not shown]`;
    }
    default: return "[Content of an unknown kind, not shown]";
  }
}

function size(base64: string): string {
  return `${Math.ceil((base64.length * 3) / 4 / 1024)} KB`;
}
