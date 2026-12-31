# Transparency

## How this was built

The first version was written on 31 December 2026 by AI, at the request of the
project's owner. One lead agent (Claude Opus 5.6) wrote the contract between the parts, and three
helper agents wrote the agent core, the workspace and desktop shell, and the window. The
lead then joined the parts, reviewed the permission and server code, and wrote the
end-to-end test and these documents. Version 0.2 was made the same way on the same day:
two helpers wrote language support and MCP, and the lead did the rest. No person has reviewed the code yet.

## What Khula sends

Only what the agent needs, only to the model server in your settings: your messages and the images you attach, the
conversation so far, tool results such as files it read and command output, and
`AGENTS.md` in trusted projects. Khula has no telemetry and no server of its
own. It asks GitHub for new versions only when you press the button in Settings or have turned on the check at start. MCP servers you add receive the input of the tool calls you allow. The TypeScript
server's habit of downloading type packages is turned off. Commands you approve can use the network like any other program.

Open **Activity log** in the agent panel to see each request, which files and images were newly sent,
token counts, tool calls and decisions, or export them as JSON.

## What has and has not been tested

| | |
|---|---|
| Tested on Linux | More than 400 unit and integration tests; 34 flows through the window; a complete bug fix with approval, test run, MCP tool, language support and undo, in the browser, desktop and packaged versions |
| Windows and macOS | GitHub runs the tests and the bug fix there on every change; [see the results](https://github.com/Kunal650/khula-ide/actions). The project owner has used Khula on Windows; no person has on macOS yet |
| Tested only against local stand-ins | Both model connections, through the official SDKs. First real use, 31 December 2026: with 0.2.1 on Windows, Gemini (`gemini-4-hydrogen`) wrote a function and its test and ran the test, each step approved by hand. 0.2.0 failed on the second step. With the code of 0.5 on Linux, Qwen 3.5 4B (Q4) in Ollama fixed the sample project's bug, ran its tests and read a screenshot, on four processor cores with no network; `test/real/run.mjs` repeats this with any model. The published 0.5.0 on Windows with gemini-3.5-flash-lite did the same task, wrote a small server, started it and read its output; after the Stop button it no longer answered. **A few small tasks with three models**; Claude and OpenAI have not been tried for real |
| Not tested | Most features of 0.3 to 0.5 with a real model; installing an update from inside Khula; seeing a system notification on Windows or macOS; saving keys in the keychain of macOS or Linux, screen readers, very large projects |

Cost figures are estimates from a price list in the code (`src/core/providers/prices.ts`).
Your provider's bill is what counts.
