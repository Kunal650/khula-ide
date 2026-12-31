# Contributing

Thank you for helping. Bug reports from real models, macOS and Windows are the
most useful thing right now.

## Set up

```sh
npm ci
npm run check       # types and unit tests
npm run test:ui     # the window against a mock core (needs Chrome)
npm run test:e2e    # the whole product, browser and desktop
node test/real/run.mjs <model> [server address]   # a real model fixes the sample bug; hosted ones cost money
```

Set `CHROME` if Chrome is not at `/usr/bin/google-chrome`. On a machine without a
display, put `xvfb-run -a` in front of the desktop test.

## Rules of the house

1. `src/shared/protocol.ts` is the contract between the core and the window.
   Discuss changes to it in an issue first.
2. Anything that lets the agent do more without asking needs a test that tries to
   break it.
3. Anything Khula sends or changes must appear in the activity log.
4. No telemetry.
5. New libraries need a licence compatible with Apache-2.0 and a reason.
6. Write your own code, prompts and designs. Do not copy them from other products.
7. If AI wrote a substantial part of a change, say so in the pull request.

Contributions are licensed under Apache-2.0. Be kind and assume good intent;
maintainers may remove comments or people that make this a bad place to be.
