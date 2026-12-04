# Scheduled events as pi-durable tasks

Date: 2026-12-04. Question: can scheduled events (and later background job records) move from mikan's daemon timers and event files to pi-durable tasks in each office's storage? Background: [pi-official-packages-2026-12.md](pi-official-packages-2026-12.md), POC 4, and the 24.8-day `setTimeout` overflow fixed in `4d903b2c`.

## Today

- `src/events/index.ts` (394 lines): payload schema, filename rules, `OfficeEventStore` (one JSON file per event under the office's host-only state dir), `upcomingRuns` (croner).
- `src/events/scheduler.ts` (about 260 lines): loads every office's files at start, arms `setTimeout` for one-shot and croner for periodic events, delivers through `MessagingBot.enqueueEvent`, removes one-shot files after delivery.
- Callers: the `event` tool (`create`, `list`, `read`, `update`, `delete` by filename) through `OfficeEventStore`; the Admin portal through the same store; `main.ts` wiring. Production holds 21 records.

## Facts established by experiment

| Question                                                                                | Answer                                                                                                                                                                                                                                      | Evidence                                         |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Does a sleeping task fire on time, survive a restart, and fire a missed time at reopen? | Yes                                                                                                                                                                                                                                         | POC 4 (`poc4-durable-schedule.ts`)               |
| Does a sleep past 24.8 days stay asleep?                                                | Yes                                                                                                                                                                                                                                         | POC 4b                                           |
| Can an office storage be closed while its event waits?                                  | Yes, with `HarnessOptions.onWake`: the Harness arms no timer and reports `{ active, at }` whenever its next wake changes; nothing fires while closed; reopening and `resume()` fires the task once; a further reopen does not fire it again | POC 5 (`poc5-onwake.ts`)                         |
| Does opening an office storage abort a waiting event?                                   | No, if the task is created `background: true`: `OfficeStorage.abortUnfinishedWork` skips background and owned tasks                                                                                                                         | `src/sessions/session-store.ts` `unfinishedWork` |
| Can the `event` tool and Admin list events without files?                               | Yes: `scanTasks({ kind, status })`                                                                                                                                                                                                          | pi-durable `types.d.ts`                          |
| Is the Harness scheduler started without a call?                                        | No: `resume()`, or a submit, wait, signal, or abort, starts it                                                                                                                                                                              | POC 4 first run; mikan already calls `resume()`  |

## Design (option A, proposed)

1. **Event task** (`mikan.event`, background, owned by the office's root conversation): input is today's payload plus its name. Phases: `wait` sleeps until the next time (one-shot: `at`; periodic: croner's next run after now, so missed runs are skipped as today); `deliver` calls the platform's `enqueueEvent`, then ends (one-shot) or computes the next time and sleeps again (periodic). Delivery is at least once, as today: a crash between `enqueueEvent` and the commit after it repeats the delivery.
2. **Wake index**: each office storage opens with `onWake`, which writes the earliest wake to a host-only file beside `sessions.db` (atomic, only when `at` changes). One host timer, armed in steps of at most 2^31 - 1 ms, opens the office storage when its time comes, calls `resume()`, and releases it once `wake().active` is false. At start mikan reads every office's index instead of every event file.
3. **`OfficeEventStore` keeps its interface** (create, list, read, update, delete by name) on top of the task: create creates a task, update aborts and recreates, delete aborts, list and read scan live `mikan.event` tasks. The `event` tool and Admin do not change.
4. **Migration step** `0014-events-to-tasks`: each `events/*.json` becomes a task; the file is removed after its task is stored.
5. `src/events/scheduler.ts` is removed. `index.ts` keeps the payload schema, filename rules, and `upcomingRuns`.

## Open questions

- **Delivery port**: a task phase runs in the mikan process but `OfficeStorage` is opened from a static pool that has no platform bots. Options: a delivery port set once on the office storage pool at startup, or task phases that only write a mikan document the platform side watches. Needs a decision with tests that do not share a process-wide global.
- **Admin edits by hand**: today a hand-edited event file takes effect on the next start. With tasks there is no file to edit; Admin and the tool remain the paths.
- **Wake for other work**: `onWake` also reports retries and other sleeps of an office; the host timer then opens that office for them too, which is the behavior those tasks expect but today get only while the storage happens to be open.
- **Background job records** (`jobs.json`) follow the same pattern with a signal for the exit; out of scope for the first change.

## Decision: not adopted (2026-12-04)

Office storages close when idle, so durable sleeps need `onWake` plus a host-side wake index and a host timer that opens the office when due. That timer is a scheduler: the change would replace `scheduler.ts` (about 260 lines) and the event file store (about 150) with a wake keeper, an event task, a task-backed store, a delivery port into task phases, and a migration step, about the same amount of code, and add a wake index as new state. What drove the question, the 24.8-day overflow, is fixed in place (`4d903b2c`), and today's scheduler already fires a late one-shot at start and skips periodic runs missed in downtime. By the AGENTS.md bar (least new code, state, and special cases), keeping the scheduler wins.

Revisit when office storages stay open for the process's life (then durable sleeps need no wake index), or when Pi offers a host-wide wake for many storages.

## Next steps if revisited (AGENTS.md)

1. Decide the delivery port (step 3), with a prototype.
2. Acceptance eval on `main` first: an event created through the `event` tool fires at its time; a one-shot 30 days out does not fire early; a periodic event fires each period and skips runs missed during downtime; delete and update take effect; a one-shot due during downtime fires once at start; existing event files are migrated; Admin lists them.
3. Implement test-first, verify, and ship together with the job records or alone.
