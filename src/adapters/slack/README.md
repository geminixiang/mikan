# src/adapters/slack

## Local use

- `bot.ts`: `SlackMessagingBot`; `input.ts` normalizes every Slack input and `receipts.ts` records each occurrence once.
- `slackAppManifest()` in `app-config.ts` is the single source of truth for normal Slack onboarding and sync.
- `blocks.ts` and `markdown.ts` render replies; `suggested-replies.ts` owns the suggested-reply buttons.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/slack-*.test.ts`.
