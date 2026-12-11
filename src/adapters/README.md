# src/adapters

Block: **Edge**. Ownership, contracts, and allowed consumers are in [docs/architecture.md](../../docs/architecture.md); this file covers local use only.

## Local use

- `intake.ts`: `processMessageIntake`, the one ingress pipeline every platform bot calls.
- `progressive-renderer.ts`: renders a run's main message over time; platform contexts supply transport only.
- Platforms: `slack/`, `discord/`, `telegram/`, `github/`, each a `MessagingBot` (`bot.ts`) plus a `ConversationContext` factory (`context.ts`). `commands/` holds the slash commands; `web/` the admin, login, session-view, and desktop portals.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/adapters-intake.test.ts` and the `src/test/<platform>-*.test.ts` files.
