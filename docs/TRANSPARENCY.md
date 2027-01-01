# Transparency

## How this was built

The first version was written on 31 December 2026 by AI, at the request of the
project's owner. One lead agent (Claude Opus 5.6) wrote the contract between the parts, and three
helper agents wrote the agent core, the workspace and desktop shell, and the window. The
lead then joined the parts, reviewed the permission and server code, and wrote the
end-to-end test and these documents. Version 0.2 was made the same way on the same day:
two helpers wrote language support and MCP, and the lead did the rest. No person has reviewed the code yet.

## What Khula sends

Only what the agent needs, only to the model server in your settings: your messages and the images and text files you attach, the
conversation so far, tool results such as files it read and command output, and
`AGENTS.md` in trusted projects. Khula has no telemetry and no server of its
own. It asks GitHub for new versions only when you press the button in Settings or have turned on the check at start. MCP servers you add receive the input of the tool calls you allow. Web pages are read only from addresses that you
allow. The TypeScript
server's habit of downloading type packages is turned off. Another agent that you add, such as Gemini CLI, is a separate program: what it sends, and to whom, is up to it, and the activity log
shows only what it tells Khula. The ready-made entries start it with `npx`, which downloads it from npm. Commands you approve can use the network like any other program.

Open **Activity log** in the agent panel to see each request, which files and images were newly sent,
token counts, tool calls and decisions, or export them as JSON.

## What has and has not been tested

| | |
|---|---|
| Tested on Linux | More than 570 unit and integration tests; 48 flows through the window, one of which looks for accessibility faults with axe; a complete bug fix with approval, test run, MCP tool, language support and undo, in the browser, desktop and packaged versions; the same bug fix with `khula run` in a real terminal. Language support for Go was tried with the real `gopls`; Rust and C++ were not. The real opencode 1.19.6 edited a file, ran a command, was refused an edit and was undone in Khula, with a scripted model (`test/real/opencode.mjs`) |
| The sandbox | On each change, GitHub tries about 20 ways out of the real sandbox of Linux, macOS and Windows (`test/sandbox/breakout.test.ts`); none worked. The ways that ask another program for help are also tried without the sandbox, to show which of them would work at all. No security expert has looked at it, and no real model has worked in it yet |
| Windows and macOS | GitHub runs the tests and the bug fix there on every change; [see the results](https://github.com/Kunal650/khula-ide/actions). The project owner has used Khula on Windows, and updated it there to 0.6.0 and later versions from inside Khula; no person has on macOS yet |
| Tested only against local stand-ins | Both model connections, through the official SDKs. First real use, 31 December 2026: with 0.2.1 on Windows, Gemini (`gemini-4-hydrogen`) wrote a function and its test and ran the test, each step approved by hand. 0.2.0 failed on the second step. With the code of 0.5 on Linux, Qwen 3.5 4B (Q4) in Ollama fixed the sample project's bug, ran its tests and read a screenshot, on four processor cores with no network; `test/real/run.mjs` repeats this with any model. The published 0.5.0 on Windows with gemini-3.5-flash-lite did the same task, wrote a small server, started it and read its output; after the Stop button it no longer answered. The published 0.7.0 on Windows, with the same model, read a page of nodejs.org, used a skill, and corrected a file after a command that runs after edits reported an error. The published 0.8.0 on Windows, with the same model, sent two helpers to read different files and ran the sample's tests with `khula run` in Khula's terminal after a typed yes. **A few small tasks with three models**; Claude and OpenAI have not been tried for real. The published 0.9.0 on Windows, with Gemini CLI as the other agent, added a comment after approval and ran the tests; its edit was undone with Khula's button. It was stopped while it waited for its model after that |
| Not tested | Most features of 0.3 to 0.10 with a real model; a whole task with Claude Code or Codex as the other agent (the real programs start, and ask to sign in, in Khula; nobody was signed in); signing in to a real MCP server (only to a stand-in); installing an update from inside Khula on macOS or Linux; seeing a system notification on Windows or macOS; saving keys in the keychain of macOS or Linux, use with a real screen reader |

Speed, measured with `test/perf/run.mjs` on Linux with four processor cores, in a project of 100,000 small
files: the window could be used 0.8 seconds after the start, a file was found by name in 0.4 seconds or less, and
searching the text of all files took between 2 and 8 seconds. In a small project, 95 of 100 letters typed while the
agent was writing were on the screen within 40 ms. These are single runs on one computer.

The build stops when a library in the core or the window has a licence that is not on a short list of open ones.

Cost figures are estimates from a price list in the code (`src/core/providers/prices.ts`).
Your provider's bill is what counts.
