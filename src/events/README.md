# src/events

## Local use

- `index.ts`: the scheduled-event record format (`parseEventPayload`, `buildEventPayload`, `validateEventFilename`) and `OfficeEventStore`, one office's event files.
- `scheduler.ts`: `EventScheduler` arms timers for due events and submits them through the platform bot. A periodic tick is registered under its own session key (`makeScheduledRunSessionKey`, ADR 0051); one-shot and immediate events use the conversation's main session.
- `jobs.ts`: `BackgroundJobs` delivers pending notices from registered legacy journals. It reports the outcome as unknown: neither a guest exit file nor a legacy `ended` field proves an engine result. New jobs use the Sandbox engine lease. Recovery cannot start or signal a process.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/events.test.ts src/test/event-format.test.ts src/test/background-jobs.test.ts`.
