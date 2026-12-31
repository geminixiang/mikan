# src/events

## Local use

- `index.ts`: the scheduled-event record format (`parseEventPayload`, `buildEventPayload`, `validateEventFilename`) and `OfficeEventStore`, one office's event files. `scheduleDefinitionHash` is the one definition of the hash an operator approves for a recurring schedule (ADR 0053); `mikan office schedules` prints it.
- The [`event` tool](../harness/tools/event.ts) defaults to office events. For personal DM schedules it writes through verified work in the [turn journal](../runtime/turn-journal.ts), which also handles their delivery and recovery ([ADR 0061](../../docs/adr/0061-one-event-tool.md)).
- `scheduler.ts`: `EventScheduler` arms timers for office events and submits them through the platform bot. Immediate, one-shot and periodic events queue as system notices in the originating session ([ADR 0060](../../docs/adr/0060-office-events-in-the-originating-session.md)). The host records the platform suffix in `thread` on creation and preserves it on update; no suffix means top level. `periodicRunDefinition` reads a running tick's current file, hash and prompt.
- `jobs.ts`: `BackgroundJobs` delivers pending notices from registered legacy journals. It reports the outcome as unknown: neither a guest exit file nor a legacy `ended` field proves an engine result. New jobs use the Sandbox engine lease. Recovery cannot start or signal a process.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/events.test.ts src/test/event-format.test.ts src/test/scheduled-run-session.test.ts src/test/schedule-definition.test.ts src/test/background-jobs.test.ts`.
