# src/adapters/github

Block: **Edge**. Ownership, contracts, and allowed consumers are in [docs/architecture.md](../../../docs/architecture.md); this file covers local use only.

## Local use

- Experimental: settings and the conversation layout may change in a minor release.
- `bot.ts`: the GitHub `MessagingBot`, driven by signed webhooks (`webhook.ts`); `client.ts` is the REST client; `policy.ts` decides who may trigger it; `tool-pack.ts` and `tools/` are the GitHub tools.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/github-*.test.ts`.
