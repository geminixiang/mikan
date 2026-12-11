# src/sessions

Block: **Run and Pi driver (mixed directory; see the map for each file)**. Ownership, contracts, and allowed consumers are in [docs/architecture.md](../../docs/architecture.md); this file covers local use only.

## Local use

- Run: `session-key.ts` (session-key grammar: `deriveSessionKey`, `makeThreadSessionKey`, `threadSuffixOf`), `chat-history-sync.ts` (`ChatHistorySync` replays the conversation log into a session), `history-line.ts` (history line formatting).
- Pi driver: `session-store.ts` (`SessionStore`, an office's pi-durable session storage), `slot-pool.ts`, `compaction-summary.ts`, `types.ts` (transcript entry types).
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/session-key.test.ts src/test/chat-history-sync.test.ts src/test/session-store.test.ts src/test/office-sessions.test.ts`.
