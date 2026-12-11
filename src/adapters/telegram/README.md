# src/adapters/telegram

Block: **Edge**. Ownership, contracts, and allowed consumers are in [docs/architecture.md](../../../docs/architecture.md); this file covers local use only.

## Local use

- `bot.ts`: the Telegram `MessagingBot` (grammY long polling); `context.ts` renders replies as Telegram HTML; `suggested-replies.ts` owns the inline keyboard.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/telegram-*.test.ts`.
