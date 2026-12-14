# src/adapters/telegram

## Local use

- `bot.ts`: the Telegram `MessagingBot` (grammY long polling); `context.ts` renders replies as Telegram HTML; `suggested-replies.ts` owns the inline keyboard.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/telegram-*.test.ts`.
