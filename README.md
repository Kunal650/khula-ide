# Khula

**An open source IDE with an AI agent that shows every step it takes.**
*Khula* (खुला) means "open" in Hindi.

You describe a task. The agent reads your code, proposes edits, runs commands
and checks its work. Nothing changes until you approve it, everything it sends
or does is in a log you can read, and one button undoes all of its edits.

> **Status: early alpha (0.1).** It works end to end in our tests, on Linux.
> The tests use a scripted stand-in for the model, so runs with real models,
> and macOS and Windows, still need people to try them. See
> [what is tested](docs/TRANSPARENCY.md#what-has-and-has-not-been-tested).

## What it does

- **Editor**: tabs, file tree, quick open, project search, Git staging and commits, terminals
- **Agent**: streams its answer, reads, searches, edits files, runs commands, and can be stopped at any time
- **Three modes**: *Ask* before every change (the default), *Plan* first, or *Auto-edit*
- **Review**: accept or reject each change in an edit separately, with hidden characters made visible
- **Undo**: restores every file the agent edited (not the side effects of commands)
- **Your model**: Claude with your own key, or any OpenAI-compatible server, including local ones such as Ollama and LM Studio
- **Activity log**: what was sent to which server, every decision, exportable as JSON
- **Restricted mode**: a folder you have not trusted cannot run anything
- **No telemetry**, no account, no server of ours

## Start

You need [Node.js](https://nodejs.org) 22.18 or later and Git. On Linux you also
need a C++ toolchain and Python (`build-essential python3`), because the terminal
library is compiled during installation.

```sh
git clone https://github.com/Kunal650/khula-ide.git
cd khula-ide
npm ci
npm run desktop     # the desktop app
npm start           # or in your browser: prints a private local address
```

Then open **Settings** and pick a model:

| Model | What to enter |
|---|---|
| Claude | Your Anthropic API key. The provider bills you for use. |
| Ollama | Base URL `http://localhost:11434/v1` and the name of a model that supports tools. Set a context limit that fits it. |
| LM Studio | Base URL `http://localhost:1234/v1` and the model name |
| Other OpenAI-compatible | Its base URL, model name and key |

The desktop app keeps keys encrypted with your operating system's keychain. The
browser version keeps them in memory only; you can also set `ANTHROPIC_API_KEY`
or `OPENAI_API_KEY` before you start it.

Put instructions for the agent in an `AGENTS.md` file at the root of your project.

## Not there yet

- Language servers: only syntax errors in TypeScript and JavaScript, and no go to definition across files
- MCP servers, the Agent Client Protocol, hooks and subagents
- Extensions
- Ready-made installers

These follow the [roadmap](docs/ROADMAP.md).

## Learn more

[How it works](docs/ARCHITECTURE.md) ·
[How it was built, and what is tested](docs/TRANSPARENCY.md) ·
[Security](SECURITY.md) ·
[Contributing](CONTRIBUTING.md)

## Licence

[Apache-2.0](LICENSE). Khula is an independent project. It is not affiliated with
or endorsed by Anthropic, OpenAI or any other model provider.
