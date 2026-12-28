# src/sessions

## Local use

- Run: `session-key.ts` (session-key grammar: `deriveSessionKey`, `makeThreadSessionKey`, `threadSuffixOf`), `chat-history-sync.ts` (`ChatHistorySync` replays the conversation log into a session), `history-line.ts` (history line formatting).
- Pi driver: `session-store.ts` (`SessionStore`, an office's pi-durable session storage), `transcript.ts` (paged transcript reads and durable entry encoding), `slot-pool.ts`, `compaction-summary.ts`, `types.ts` (transcript entry types). Use Session View or `mikan office sessions` as appropriate; don't open the live database from another process.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/session-key.test.ts src/test/chat-history-sync.test.ts src/test/session-store.test.ts src/test/office-sessions.test.ts`.
