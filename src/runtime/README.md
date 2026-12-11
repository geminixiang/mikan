# src/runtime

Block: **Run**. Ownership, contracts, and allowed consumers are in [docs/architecture.md](../../docs/architecture.md); this file covers local use only.

## Local use

- `conversation-runtime.ts`: `createConversationRuntime`, the object platform bots hand events to (`handleEvent`, `handleStop`, `forceStop`, `handleNewCommand`).
- `conversation-input.ts`: `createConversationEvent` and `createConversationMessage` build Run's inputs from a platform and conversation ID.
- `session-lifecycle.ts`: `SessionLifecycle` keeps each session's runner state and run queue.
- `types.ts`: the submit and reply ports (`ConversationEvent`, `ConversationMessage`, `ConversationResponder`, `MessagingBot`, `MessagingInfo`) and session routing options.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/session-runtime.test.ts src/test/session-lifecycle.test.ts`.
