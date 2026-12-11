# src/cli

Block: **Edge**. Ownership, contracts, and allowed consumers are in [docs/architecture.md](../../docs/architecture.md); this file covers local use only.

## Local use

- `boot.ts`: `resolveBoot` turns argv into a `BootPlan` for `src/main.ts`; `helpText` is `mikan --help`.
- Subcommands: `migrate.ts` (`mikan migrate`), `onboard.ts` (`mikan onboard`), `office.ts`, `slack.ts`; `pm2-ecosystem.ts` renders the PM2 ecosystem file.
- `process-lifecycle.ts`: `createProcessShutdownHandler` runs the shutdown steps once, in order.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/boot.test.ts src/test/cli-commands.test.ts src/test/onboard.test.ts src/test/process-lifecycle.test.ts`.
