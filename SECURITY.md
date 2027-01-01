# Security

## Report a problem

Please report vulnerabilities privately, through **Security > Report a
vulnerability** on GitHub, not in a public issue. Include the steps to reproduce.

## What Khula protects against

- **Unasked changes.** Edits and commands wait for approval by default. Rules and
  trust are kept in your user folder, so a project cannot grant itself anything.
- **Unfamiliar projects.** Until you trust a folder, commands, terminals, Git,
  language servers, formatters, MCP servers and auto-edit are off. Git is included because a repository's own configuration can
  run programs.
- **Files outside the project.** The agent's file tools reject paths and links that
  leave the folder, and never write to `.git` or `.khula`.
- **Web pages.** The agent asks before it reads one, and you see the whole address, since an address can carry
  data out. Khula sends no cookies, follows a redirect only within the same site, and refuses addresses
  in your own network. A page is given to the model as text.
- **Skills.** Those of a project count only when you trust it, and cannot take the place of one of yours. A skill gives no permission.
- **Helpers.** They can only read, never files that usually hold passwords or keys, and cannot start helpers of their own.
- **The terminal.** `khula run` uses the same checks. Only a typed yes allows a step, and keys pressed before the question
  appeared do not count. Without a person at the terminal, what needs a yes is refused.
- **MCP servers.** Only you can add one; a project cannot. Every tool call shows its full
  input and waits for approval, unless you always allow that tool. Secrets are tied to
  the exact command or address you entered them for.
- **Other agents.** Only you can add one; a project cannot. It starts only in a folder you trust. What it asks for waits for you, and a
  deny rule refuses a command that it names. Some agents, such as Gemini CLI, name a command only in a title and only describe a
  long one; the card then says so, because your deny rules cannot see what is not there. Your allow rules do not count for it, and auto-edit says yes only to edits whose changes it shows,
  to ordinary files of the project. Files it reads or writes through Khula pass the same checks as those of
  Khula's agent. It gets the secrets you entered for that exact program, and not your model keys, MCP servers or skills.
- **Signing in to an MCP server.** You see which site the server sends you to before it opens. Khula listens on 127.0.0.1 only
  while you sign in, checks that the answer belongs to that sign-in, and sends the token to that server alone. It is kept
  like a key: encrypted by the desktop app, in memory only in the browser version.
- **Hidden text.** Invisible and direction-changing characters are shown in
  commands and diffs.
- **Other websites.** The local server listens on 127.0.0.1 only, checks the Host
  and Origin of requests, and needs a random token that changes at every start.
- **Leaked keys.** Keys and MCP secrets are not sent to the window, written to logs or sessions, or
  passed to commands and terminals. Each MCP server gets only its own.

## The sandbox

You turn it on for a project in Settings. Commands of Khula's agent then start with less power than you have. You are still asked about each
one, and the card says where it runs.

| In the sandbox, a command | Linux | macOS | Windows |
|---|---|---|---|
| can change files outside the project | no | no | no, except in other projects whose sandbox is on and a few places that Windows gives to any program |
| can change `.git` and `.khula` in the project | no | no | no |
| can use the network | only if you allow it | only if you allow it | **yes** |
| can talk to servers on this computer | only its own | **yes** | **yes** |
| can read `.ssh`, `.aws`, browser data and the like | no | no | **yes** |
| can read your other files | **yes** | **yes** | **yes** |
| ends with everything it started | yes | what leaves its group goes on, in the sandbox | yes |
| means | [bubblewrap](https://github.com/containers/bubblewrap), which you install | `sandbox-exec`, part of macOS | a low integrity level, set by Khula's helper |

- If the sandbox cannot start, the command does not run. The agent can ask to run one outside; an allow rule never does that.
- On Windows, Khula puts a label on the project's folder, and takes it away when you turn the sandbox off. It says that programs with low
  rights may write there, if they run as you. Programs that lie in the folder start with low rights themselves as long as it is there, also
  when you start them. One that writes to other places, such as an app you build there, then fails until you turn the sandbox off.
- It limits a command while it runs. What the command leaves in the project, such as a changed script, can still do harm when you run it later.
- It does not cover other agents, MCP servers, commands after edits, language servers and your own terminal.
- `test/sandbox/breakout.test.ts` tries to get out on all three systems, on every change. That it fails is no proof that there is no way.
  One gap we know: on GitHub's Windows machines, asking Explorer to start a program does nothing even without the sandbox, so the test cannot
  show that the sandbox stops it on a normal PC.

## What it does not protect against

- **Without the sandbox, an approved command can do anything you can.** The sandbox is off until you turn it on. Undo does not
  reverse what a command did, in the sandbox or not.
- **On Windows, a program can outlive the command that started it, without the sandbox.** A command
  that is stopped or timed out ends with everything it started. After a command
  that ended by itself, Windows cannot find what it left running in the background.
- **A process that keeps running does so until it is stopped.** Starting one asks like any command, and a rule that
  always allows a command also allows to keep it running. Khula ends it with the session, when you withdraw trust and when it closes;
  if Khula itself crashes, it can stay.
- **Updates are only as safe as the release page.** Khula compares a download with the checksum published beside
  it on GitHub. That finds a damaged file, not one that somebody with access to the repository replaced.
- **Commands after edits run without asking.** Only you can set them, for one project, and they run only while it is trusted. There
  is no shell, so a file name cannot turn into a command. A formatter can still run code of the project, such as its settings file.
- **A language server that you add runs as you,** in trusted folders. Some run build scripts of the project.
- **What a web page says reaches the model.** Always allowing a site also allows any address on it, with whatever the
  model puts in it.
- **Unsaved text is stored unencrypted** in your user data folder until you save or close the file. Files that usually hold
  passwords or keys are left out, so their unsaved text is lost in a crash.
- **A local MCP server is a program that runs as you.** Khula controls when its tools are
  used, not what the program does. The same goes for what a remote server does with
  the input it gets.
- **Another agent is a program that runs as you.** It can read, change and send anything you can, without asking Khula. Whether it asks depends on
  the agent and its own settings: opencode, for one, asks only when told to, which the form in Settings does for it, and Claude Code starts in a mode in which it decides for itself, which Khula changes to the one that asks. Khula shows what the agent says it
  will do and cannot check that it does just that. Edits it makes without asking cannot be undone here; Khula says so when the agent reports them.
  The spending limit is checked only before each message, with the cost that the agent reports, if it does.
- **Deny rules match text.** They catch many disguises, but a script or a variable can
  still hide a command. Use them as a guard rail, not as a wall.
- **Keys in environment variables.** On Linux, a command running as you can read the
  environment Khula was started with. Entering the key in Settings avoids this.
- **Prompt injection.** The agent is told to treat file contents and command output as
  data, but a model can be fooled. Approval is the real protection, so read
  what you approve, above all in projects you did not write.
- **Files with secrets are known by their name.** The agent asks before it reads `.env`, private keys
  and similar files, but a password inside an ordinary file is not noticed, and a command you allow can
  read any file.
- **A project's formatter is a program of that project.** In a trusted folder, formatting a file runs the
  Prettier, Biome, Ruff or Black installed there.
- **Images are sent as they are.** Khula cannot see a password in a screenshot. Drawing the image anew
  removes hidden data such as the place a photo was taken, not what the picture shows.
- **Files you attach are sent whole.** Khula asks first when the name or a private key in it suggests a secret, and
  notices nothing else.
- **The spending limit is an estimate.** It uses Khula's price list, is checked before each request and so can be
  passed by one, or by one for each helper at work, and does nothing for a model whose price is not known. Set a limit at your provider as well.
- **Your model provider sees what is sent.** The activity log shows which files, and how many images.

Session history, including file contents the agent read and what you attached, is stored unencrypted in
your user data folder. Delete a session in the agent panel to remove it, or have
Khula delete those you have not used for some days, under Limits in Settings.
