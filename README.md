# Khula

**An open source IDE with an AI agent that shows every step it takes.**
*Khula* (खुला) means "open" in Hindi.

You describe a task. The agent reads your code, proposes edits, runs commands
and checks its work. Nothing changes until you approve it, everything it sends
or does is in a log you can read, and one button undoes its edits: those of the
last request, or all of them.

> **Status: early alpha (0.10).** It works end to end in our tests. The tests use a
> scripted stand-in for the model. Real models have done two small tasks: Gemini on
> Windows, and Qwen 3.5 on an ordinary processor with the network off. More runs are needed. See
> [what is tested](docs/TRANSPARENCY.md#what-has-and-has-not-been-tested).

## What it does

- **Editor**: tabs, file tree, quick open, project search and replace with a preview, terminals, and settings for font size, tabs, wrapping, saving and formatting
- **Language support**: errors, completion, hover help, go to definition and find references, rename in all files and format for TypeScript, JavaScript and Python. A project's own Prettier, Biome, Ruff or Black is used if it has one
- **Other languages**: add the language server you have installed, such as `gopls` for Go, `rust-analyzer` or `clangd`, in Settings
- **First start**: connect a model step by step, and try the agent on a small sample project
- **Git**: stage, commit, discard, switch and create branches, push and pull, the history of a branch or a file, and merging with a choice for each conflict
- **Agent**: streams its answer, reads, searches, edits files, runs commands, and can be stopped at any time. A message you send while it works is read before its next step. It sees the type errors its edits cause and can correct them
- **Sandbox**: for each project you can have the agent's commands run where they can change only the project. On macOS and Linux they also have no network, unless you allow it, and cannot read the usual places of keys. [What it does on each system](SECURITY.md#the-sandbox)
- **Servers and watchers**: the agent can start one, read its output and stop it. You see what runs and can stop it too
- **Attachments**: paste, drop or attach text files and, for models that accept them, screenshots
- **Web pages**: the agent can read a page, such as documentation. You see the address first and allow it once or for that site
- **Helpers**: for a wide question the agent can send up to four helpers to read different parts of the project at the same time. They cannot change anything, and you see what each one does
- **Terminal**: `khula run "fix the failing test"` does the same work without the window, with the same questions and rules
- **Other agents**: work with Gemini CLI, Claude Code, Codex, opencode or another agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com) in the same chat panel. What it asks for is shown to you with the same diffs; what it does without asking, Khula cannot stop
- **Skills**: instructions for a kind of task, in the common `SKILL.md` form. The agent reads one when it fits, or when you begin a message with `/name`
- **Commands after edits**: have your formatter or linter run on each file the agent changes; it is told what they say
- **Unsaved text is kept**: after a crash or a power cut it is back in its tab
- **Notifications**: when the agent needs your answer or has finished while you are in another window
- **Three modes**: *Ask* before every change (the default), *Plan* first, or *Auto-edit*
- **Review**: accept or reject each change in an edit separately, with hidden characters made visible
- **MCP tools**: connect local or remote MCP servers, and sign in with your browser where one asks for it; the agent asks before it uses a tool
- **Passwords and keys**: files such as `.env` or a private key are read only after you say yes, in every mode, and are left out of the agent's searches
- **Undo**: takes back the last request, or every edit of the agent (not the side effects of commands)
- **Your model**: Claude with your own key, or any OpenAI-compatible server, including local ones such as Ollama and LM Studio. Save several and switch between them in the chat
- **Limits**: have the agent stop and ask when a session has cost a certain amount, and have sessions deleted that you have not used for some time
- **Activity log**: what was sent to which server, every decision, exportable as JSON. An estimate of the cost for Claude, Gemini and OpenAI models
- **Updates**: Khula looks for a new version when you ask, or at each start if you turn that on, and checks its checksum
- **Restricted mode**: a folder you have not trusted cannot run anything
- **No telemetry**, no account, no server of ours

## Install

Installers for Windows, macOS and Linux are on the
[releases page](https://github.com/Kunal650/khula-ide/releases). On Windows, take
the `.exe`. They are not signed yet, so Windows and macOS warn before they open
them. `SHA256SUMS.txt` lists their checksums.

## Run from source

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

Khula then asks for a model. **Settings** has the same and more:

| Model | What to enter |
|---|---|
| Claude | Your Anthropic API key. The provider bills you for use. |
| Gemini | Base URL `https://generativelanguage.googleapis.com/v1beta/openai`, your Gemini API key and the name of a Gemini model. |
| Ollama | Base URL `http://localhost:11434/v1` and the name of a model that supports tools. Set a context limit that fits it. |
| LM Studio | Base URL `http://localhost:1234/v1` and the model name |
| Other OpenAI-compatible | Its base URL, model name and key |

**Show the server's models** lists what your server has, so you need not type a
name. A lighter model is often many times faster.

**Save model** also asks the server whether the address, key and name are right, and
says what is wrong if they are not. A key is sent only to the server you entered it for.

The desktop app keeps keys encrypted with your operating system's keychain. The
browser version keeps them in memory only; you can also set `ANTHROPIC_API_KEY`
or `OPENAI_API_KEY` before you start it. `OPENAI_API_KEY` is used for
`api.openai.com`, or for the server in `OPENAI_BASE_URL`, and for no other.

Put instructions for the agent in an `AGENTS.md` file at the root of your project.

A skill is a folder with a `SKILL.md` file in it, which begins with its name and a description:

```markdown
---
name: release
description: How to publish a new version of this project
---
1. Run all tests. 2. ...
```

Yours are in `~/.agents/skills` or `~/.claude/skills`. A project you trust can bring its own in the same folders.

## Other agents

Add one under **Other agents** in Settings, then pick it in the menu with the models, next to where you write. Each
session belongs to one agent. The buttons for Gemini CLI, Claude Code, Codex and opencode fill in the form; they
need Node.js, and `npx` downloads the agent from npm at its first start, which can take some minutes. The agent brings its own model, account and bill.

Another agent is a program that runs with your rights. Khula's rules, diffs and undo cover what it asks Khula for, and some agents ask
only if they are told to. [Security](SECURITY.md) says what that means.

## In a terminal

Khula's own terminal knows the command `khula`:

```sh
khula run "Why does the total come out wrong?"
khula run --mode plan --folder ../shop "Add a discount code"
khula run - < task.md            # the task is in a file
khula run --continue "Now add a test"
khula run --agent "Gemini CLI" "Fix the failing test"   # an agent added in Settings
```

In another terminal, use its full path: `C:\Program Files\Khula\resources\bin\khula.cmd` on Windows,
`/Applications/Khula.app/Contents/Resources/bin/khula` on macOS. The AppImage does not have it. From source, it is `node dist/core/cli.js run`
after `npm run build`.

The model, keys, rules and trusted folders are those of the app. Where the app cannot run, such as on a server without a
screen, set `ANTHROPIC_API_KEY`, or `OPENAI_API_KEY` and `OPENAI_BASE_URL`. If nobody is there to answer, such as in a script,
everything that needs a yes is refused. The agent's words go to standard output and the rest to standard error.

| Exit code | Meaning |
|---|---|
| 0 | Finished |
| 1 | Failed or stopped |
| 2 | The command was written wrongly |
| 3 | Finished, but something was refused because nobody could answer |
| 130 | You pressed Ctrl+C |

## Not there yet

- A sandbox for other agents and for commands after edits
- Extensions
- Signed installers

These follow the [roadmap](docs/ROADMAP.md).

## Learn more

[How it works](docs/ARCHITECTURE.md) ·
[How it was built, and what is tested](docs/TRANSPARENCY.md) ·
[Security](SECURITY.md) ·
[Contributing](CONTRIBUTING.md)

## Licence

[Apache-2.0](LICENSE). Khula is an independent project. It is not affiliated with
or endorsed by Anthropic, OpenAI or any other model provider.
