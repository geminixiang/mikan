# src/cli

## Local use

- `boot.ts`: `resolveBoot` turns argv into a `BootPlan` for `src/main.ts`; `helpText` is `mikan --help`.
- Subcommands: `onboard.ts`, `office.ts`, `slack.ts`, `doctor.ts`; `pm2-ecosystem.ts` renders the PM2 ecosystem file. `mikan migrate` was removed in 2.0; follow the [1.8 upgrade guide](../content/docs/upgrade-2.0.0.md).
- `process-lifecycle.ts`: `createProcessShutdownHandler` runs the shutdown steps once, in order.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/boot.test.ts src/test/cli-commands.test.ts src/test/onboard.test.ts src/test/process-lifecycle.test.ts`.
