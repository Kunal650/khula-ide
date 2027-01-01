import type { Message } from "../providers/types.ts";

/** The conversation as text of limited length, keeping mostly the latest part. */
export function digest(history: Message[], maxChars: number): string {
  const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)} [...]` : text);
  const lines = history.flatMap((message): string[] => {
    if (message.role === "assistant") {
      return [
        ...(message.text ? [`Assistant: ${clip(message.text, 4000)}`] : []),
        ...message.toolCalls.map((c) => `Assistant called ${c.name}: ${clip(JSON.stringify(c.input), 600)}`),
      ];
    }
    return message.parts.map((part) =>
      part.type === "text" ? `Person: ${clip(part.text, 6000)}` : part.type === "image" ? "Person: [an image]" : `Tool result: ${clip(part.output, 800)}`);
  });
  const text = lines.join("\n");
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars / 4);
  return `${text.slice(0, head)}\n[... left out ...]\n${text.slice(text.length - (maxChars - head))}`;
}
