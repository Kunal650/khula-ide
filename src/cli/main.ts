import path from "node:path";
import { text } from "node:stream/consumers";
import { APP_NAME } from "../shared/protocol.ts";
import { parseArgs, USAGE, UsageError } from "./args.ts";
import { keyboard } from "./console.ts";
import { type CoreHandle, startCore } from "./core.ts";
import { connect } from "./rpc.ts";
import { FAILED, runTask } from "./run.ts";
import { openScreen } from "./screen.ts";
import { shown } from "./text.ts";

/** Put in by scripts/build.mjs. */
declare const KHULA_VERSION: string | undefined;

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args === "help") { console.log(USAGE); return 0; }
  if (args === "version") { console.log(`${APP_NAME} ${typeof KHULA_VERSION === "string" ? KHULA_VERSION : "from source"}`); return 0; }
  if (args.task === "-") args.task = await text(process.stdin);
  if (!args.task.trim()) throw new UsageError("The task is empty.");
  args.folder = path.resolve(args.folder);

  const stop = new AbortController();
  let core: CoreHandle | null = null;
  const onStop = (): void => {
    if (stop.signal.aborted) process.exit(130); // Asked twice: do not wait any longer.
    stop.abort();
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, onStop);
  // The reader of a pipe may stop early, as "head" does.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
  const input = process.stderr.isTTY ? keyboard() : null;
  const screen = openScreen({ input: input ?? process.stdin, out: process.stdout, err: process.stderr }, input !== null, onStop);
  try {
    core = await startCore(() => screen.tell("The app could not be started, so its stored keys are not there. Only keys from the environment are used.", "warn"));
    if (stop.signal.aborted) return 130;
    const api = await connect(core.address);
    try {
      const code = await runTask(api, args, screen, stop.signal);
      return stop.signal.aborted ? 130 : code;
    } finally {
      api.close();
    }
  } finally {
    screen.close();
    await core?.stop();
  }
}

main().then((code) => { process.exitCode = code; }, (error: unknown) => {
  console.error(shown(error instanceof Error ? error.message : String(error)));
  process.exitCode = error instanceof UsageError ? 2 : FAILED;
}).finally(() => process.exit());
