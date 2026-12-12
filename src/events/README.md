# src/events

Block: **Run**. Ownership, contracts, and allowed consumers are in [docs/architecture.md](../../docs/architecture.md); this file covers local use only.

## Local use

- `index.ts`: the scheduled-event record format (`parseEventPayload`, `buildEventPayload`, `validateEventFilename`) and `OfficeEventStore`, one office’s nonpersonal notice schedules. New schedules use logical filenames in a fixed private `events/registrations.sqlite` database; legacy JSON remains readable, and updating a legacy schedule replaces it with a database registration. Personal work is registered separately in Run’s journal.
- `scheduler.ts`: `EventScheduler` arms timers for due events and submits them through the platform bot.
- `jobs.ts`: `BackgroundJobs` keeps background-job records, polls for exit files, kills a job at `JOB_LIMIT_MS`, and delivers the exit notice. Call `restore()` before the first idle check and `start()` after the bots start.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/events.test.ts src/test/event-format.test.ts src/test/background-jobs.test.ts`.
