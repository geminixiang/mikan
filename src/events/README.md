# src/events

Block: **Run**. Ownership, contracts, and allowed consumers are in [docs/architecture.md](../../docs/architecture.md); this file covers local use only.

## Local use

- `index.ts`: the scheduled-event record format (`parseEventPayload`, `buildEventPayload`, `validateEventFilename`) and `OfficeEventStore`, one office's event files.
- `scheduler.ts`: `EventScheduler` arms timers for due events and submits them through the platform bot.
- `jobs.ts`: `BackgroundJobs` delivers pending notices from registered legacy journals. It reports the outcome as unknown: neither a guest exit file nor a legacy `ended` field proves an engine result. New jobs use the Sandbox engine lease. Recovery cannot start or signal a process.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/events.test.ts src/test/event-format.test.ts src/test/background-jobs.test.ts`.
