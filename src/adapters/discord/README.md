# src/adapters/discord

Block: **Edge**. Ownership, contracts, and allowed consumers are in [docs/architecture.md](../../../docs/architecture.md); this file covers local use only.

## Local use

- `bot.ts`: the Discord `MessagingBot`, loaded with `await import()` only when Discord is active. `components.ts` and `format.ts` render replies.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/discord-*.test.ts`.
