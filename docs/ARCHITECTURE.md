# How Khula works

```
Window (src/ui)                     Core (src/core)
editor, terminal, agent panel       a separate Node process
        |                             |- workspace/  files, search, Git, terminals
        |                             |- lsp/        TypeScript and Python language servers
        |                             |- mcp/        connections to your MCP servers
        |  WebSocket on 127.0.0.1     |- agent/      loop, permissions, undo, sessions
        +-----------------------------+- providers/  Claude, OpenAI-compatible
           src/shared/protocol.ts             |
                                              +--> the model server you chose
Desktop shell (src/desktop): opens the window, runs the core, keeps the keys
```

The core is a separate process so that the editor stays responsive, and so that
other clients, such as a command line, can use the same agent later.

## One turn

1. Your message goes to the model with the conversation, the tools and, in a trusted
   project, your `AGENTS.md`.
2. The model answers and may ask for tools. Reading and searching run at once.
3. An edit, command or MCP tool passes the checks in `agent/actions.ts`: deny rules, trust, mode,
   allow rules, and then you.
4. Before the first change to a file, its original is saved for undo.
5. The result goes back to the model, until it has nothing left to do.

The session is saved after every message. When it nears the context limit, the
model summarises it and continues from the summary; the full transcript stays.

## Where things are stored

Settings, trust, rules, sessions, undo copies and activity logs are in
`~/.local/share/khula` (Linux), `~/Library/Application Support/Khula` (macOS) or
`%APPDATA%\Khula` (Windows). `KHULA_DATA_DIR` changes this. Khula adds nothing to
your project by itself.

## Libraries that do the heavy lifting

Monaco (editor), xterm.js and node-pty (terminal), Electron (desktop shell), the
official Anthropic, OpenAI and MCP SDKs, TypeScript and Pyright (language servers), ws, zod, diff, ignore, marked and DOMPurify.
Everything else is this repository's own code; it is not a fork of another IDE.
