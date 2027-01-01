# How Khula works

```
Window (src/ui)                     Core (src/core)
editor, terminal, agent panel       a separate Node process
        |                             |- workspace/  files, search, Git, terminals
        |                             |- lsp/        language servers: TypeScript, Python, and yours
        |                             |- web/        reading a web page
        |                             |- sandbox/    how the agent's commands start when the sandbox is on
        |                             |- mcp/        connections to your MCP servers
        |                             |- acp/        connections to other agents
        |  WebSocket on 127.0.0.1     |- agent/      loop, permissions, undo, sessions
        +-----------------------------+- providers/  Claude, OpenAI-compatible
           src/shared/protocol.ts             |
                                              +--> the model server you chose
Desktop shell (src/desktop): opens the window, runs the core, keeps the keys
```

The core is a separate process so that the editor stays responsive, and so that
other clients can use the same agent. The command line (`src/cli`) is one: it starts a core of its own and talks to it over a
private channel instead of a WebSocket. With the installed app that core runs in Khula without a window, because only the app can
decrypt the keys.

## One turn

1. Your message goes to the model with the conversation, the tools and, in a trusted
   project, your `AGENTS.md`.
2. The model answers and may ask for tools. Reading and searching run at once,
   except that a file that usually holds passwords or keys (`src/shared/secret-files.ts`) needs a yes.
3. An edit, command, web page or MCP tool passes the checks in `agent/actions.ts`: deny rules, trust, mode,
   allow rules, and then you.
4. Before a request first changes a file, the file is saved, so that this request can be undone alone.
5. After an edit, the commands you set for such files run (`agent/hooks.ts`). Then the language server checks the file; new type errors go to the model with the result (`agent/check.ts`).
6. The result goes back to the model, with any message you sent meanwhile, until it has nothing left to do.

The session is saved after every message. When it nears the context limit, the
model summarises it and continues from the summary; the full transcript stays.

What the agent starts with `start_process` belongs to the session (`agent/processes.ts`) and goes through the same
checks as a command. Deleting the session, withdrawing trust, opening another folder and closing Khula end it.

With the sandbox on, `sandbox/index.ts` turns the command into the start of another program: bubblewrap on Linux, `sandbox-exec` on macOS, and on
Windows a small helper of Khula's own (`sandbox/windows.cs`, built with the C# compiler that is part of Windows). When that is missing, the
command does not run. `outside_sandbox` in a tool call asks you to run that one command without it; no rule allows that.

The desktop shell finds updates (`desktop/release.ts`): it reads the list of releases from GitHub, takes only version
numbers and sizes from it, builds the addresses itself, and compares the file with `SHA256SUMS.txt`.

Skills (`agent/skills.ts`) are looked for at each turn. The model gets their names and descriptions, and the text when it asks.

Helpers (`agent/helpers.ts`) are short conversations with the same model, a few reading tools and no way to ask you something. The
agent gets only their reports. Their steps and requests are in the activity log and count towards the spending limit.

Another agent (`agent/outside.ts`, `acp/`) is a program that Khula starts and talks to over its standard input and output, by the
[Agent Client Protocol](https://agentclientprotocol.com). Its session replaces Khula's own loop: a message goes to the program, and what it reports
becomes the transcript. Its requests to read or write a file or to run a command go through the checks in `agent/actions.ts`. When it asks for
permission to do something itself, you see what it says, and the files it names are saved first, so that undo works. It stops when it has been idle for some
time, and with the session, trust or folder.

A sign-in to an MCP server (`mcp/oauth.ts`) follows its specification: OAuth 2.1 with PKCE, through your browser and a
listener on 127.0.0.1. The token is renewed when it runs out; Khula never opens a sign-in by itself.

Web pages are read by the core itself (`web/page.ts`): it checks each address that a name leads to before it connects to it.

Text that is not saved goes to the core a moment after you type and is kept outside the project (`drafts.ts`) until the file is saved or closed.

Attached images are made smaller in the window and kept as files of the session (`agent/images.ts`). If a
model server refuses them, the agent goes on without them and says so.

Attached text files are part of the message itself, in the transcript and in what the model gets (`agent/files.ts`).

Before each request the session compares its estimated cost with the person's limit and asks when it is reached.
The answer is kept with the session, so neither a restart nor a new message gets around it.

Git shows a merge, rebase, cherry-pick or revert that is under way as part of its status. A file in conflict is settled
in the editor, which reads the markers Git put into it (`src/shared/git.ts`), or by taking one side as a whole.

## Where things are stored

Settings, trust, rules, unsaved text, sessions, undo copies and activity logs are in
`~/.local/share/khula` (Linux), `~/Library/Application Support/Khula` (macOS) or
`%APPDATA%\Khula` (Windows). `KHULA_DATA_DIR` changes this. Khula adds nothing to
your project by itself.

## Libraries that do the heavy lifting

Monaco (editor), xterm.js and node-pty (terminal), Electron (desktop shell), the
official Anthropic, OpenAI and MCP SDKs, TypeScript and Pyright (language servers), ws, zod, diff, ignore, htmlparser2, marked and DOMPurify.
Everything else is this repository's own code; it is not a fork of another IDE.
