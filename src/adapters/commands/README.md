# src/adapters/commands

## Contracts

- Adding a command means one handler file plus one manifest entry.
- Conversation runtime injects `isCommandText` into `ChatHistorySync` so command messages stay out of replayed history.
- Commands that change live settings (`/model`) write through `src/settings/apply.ts`, so cached runners and disk stay in step.
