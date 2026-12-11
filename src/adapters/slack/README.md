# src/adapters/slack

Block: **Edge**. Ownership, contracts, and allowed consumers are in [docs/architecture.md](../../../docs/architecture.md); this file covers local use only.

## Local use

- `bot.ts`: `SlackMessagingBot`; `input.ts` normalizes every Slack input and `receipts.ts` records each occurrence once.
- `app-config.ts`: `slackAppManifest()`; `deploy/examples/slack-app-manifest.json` must equal it.
- `blocks.ts` and `markdown.ts` render replies; `suggested-replies.ts` owns the suggested-reply buttons.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/slack-*.test.ts`.
