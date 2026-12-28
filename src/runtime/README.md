# src/runtime

## Local use

- `conversation-runtime.ts`: `createConversationRuntime`, the object platform bots hand events to (`handleEvent`, `handleStop`, `forceStop`, `handleCompactCommand`).
- `conversation-input.ts`: `createConversationEvent` and `createConversationMessage` build Run's inputs from a platform and conversation ID.
- `session-lifecycle.ts`: `SessionLifecycle` keeps each session's runner state and run queue.
- `native-ingress.ts` binds a platform installation; `turn-journal.ts` records admitted work. `reply-outbox.ts` and `file-outbox.ts` own delivery. See [state and recovery](../../docs/architecture.md#state-and-recovery) before working on these paths.
- `types.ts`: the submit and reply ports (`ConversationEvent`, `ConversationMessage`, `ConversationResponder`, `MessagingBot`, `MessagingInfo`) and session routing options.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/session-runtime.test.ts src/test/session-lifecycle.test.ts`.
