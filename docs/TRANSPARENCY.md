# Transparency

## How this was built

The first version was written on 31 December 2026 by AI, at the request of the
project's owner. One lead agent (Claude Opus 5.6) wrote the contract between the parts, and three
helper agents wrote the agent core, the workspace and desktop shell, and the window. The
lead then joined the parts, reviewed the permission and server code, and wrote the
end-to-end test and these documents. No person has reviewed the code yet.

## What Khula sends

Only what the agent needs, only to the model server in your settings: your messages, the
conversation so far, tool results such as files it read and command output, and
`AGENTS.md` in trusted projects. Khula has no telemetry, update check or server of its
own. Commands you approve can use the network like any other program.

Open **Activity log** in the agent panel to see each request, which files were newly sent,
token counts, tool calls and decisions, or export them as JSON.

## What has and has not been tested

| | |
|---|---|
| Tested on Linux | More than 200 unit and integration tests; 12 flows through the window; a complete bug fix with approval, test run and undo, in both the browser and desktop versions |
| Tested only against local stand-ins | Both model connections, through the official SDKs. **No real model has been used yet** |
| Not tested | macOS, Windows, saving keys in a system keychain, screen readers, very large projects |

Cost figures are estimates from a price list in the code (`src/core/providers/prices.ts`).
Your provider's bill is what counts.
