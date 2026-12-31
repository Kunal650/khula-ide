import { createInterface } from "node:readline";
import type { Screen } from "./run.ts";

/** What was typed before a question can be read is not an answer to it. */
const ARM_DELAY_MS = 400;
const LOOKS = { dim: "2", bold: "1", warn: "33", add: "32", remove: "31" } as const;

interface Streams {
  input: NodeJS.ReadStream;
  out: NodeJS.WritableStream;
  err: NodeJS.WritableStream & { isTTY?: boolean };
}

/** `onStop`: Ctrl+C, or the terminal is gone. */
export function openScreen({ input, out, err }: Streams, interactive: boolean, onStop: () => void): Screen & { close(): void } {
  const colours = Boolean(err.isTTY) && !process.env.NO_COLOR;
  const tell: Screen["tell"] = (line, look) =>
    void err.write(look && colours ? `\u001b[${LOOKS[look]}m${line}\u001b[0m\n` : `${line}\n`);
  const say = (text: string): void => void out.write(text);
  if (!interactive) return { say, tell, ask: null, close: () => {} };

  const reader = createInterface({ input, output: err, terminal: true, historySize: 0 });
  let current: { since: number; resolve: (line: string) => void } | null = null;
  let closed = false;
  reader.on("SIGINT", onStop);
  reader.on("close", () => { if (!closed) onStop(); });
  reader.on("line", (line) => {
    if (!current) return;
    if (Date.now() - current.since < ARM_DELAY_MS) {
      tell("That was typed before the question, so it does not count.", "warn");
      return reader.prompt();
    }
    const { resolve } = current;
    current = null;
    resolve(line);
  });
  return {
    say, tell,
    ask: (prompt, signal) => new Promise((resolve, reject) => {
      const takeBack = (): void => {
        current = null;
        reject(new Error("The question was taken back."));
      };
      if (signal.aborted) return takeBack();
      signal.addEventListener("abort", takeBack, { once: true });
      tell(`(${prompt}. Anything else is a no, and is sent to the agent.)`, "dim");
      current = {
        since: Date.now(),
        resolve: (line) => {
          signal.removeEventListener("abort", takeBack);
          resolve(line);
        },
      };
      reader.setPrompt("? ");
      reader.prompt();
    }),
    close: () => { closed = true; reader.close(); },
  };
}
