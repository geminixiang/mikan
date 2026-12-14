# src/adapters/commands

## Local use

- A command is one handler file plus one entry in `manifest.ts`; `registry.ts` dispatches them.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/commands.test.ts src/test/command-manifest.test.ts`.
