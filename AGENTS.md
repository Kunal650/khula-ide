# Instructions for coding agents

- Read `docs/ARCHITECTURE.md` and `src/shared/protocol.ts` first.
- TypeScript runs with `erasableSyntaxOnly`: no enums or parameter properties. Imports end in `.ts`.
- Text from projects, models and tools is untrusted. In the window use `textContent`; only `lib/markdown.ts` makes HTML.
- Permission code fails closed. Cover each change to it with an adversarial test.
- Run `npm run check` before you finish, and `npm run test:e2e` when you touch the core, the window and their contract.
