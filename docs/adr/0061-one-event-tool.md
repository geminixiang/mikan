---
status: accepted
---

# ADR 0061: One event tool, explicit personal access

In DM testing, “定時任務” led to an invented daily 09:00 reminder. Later, correcting 05:38 to 17:38 failed with `Owned file operation not permitted`. The agent could list a personal schedule with `event`, but could only replace it by deleting it and calling a different tool. That risks losing the reminder or running it twice.

## Decision

- Use [one `event` tool](../../src/harness/tools/event.ts) to list, read, create, update and delete. Ask about missing task or timing details rather than choosing a default time. For corrections, update the existing filename. If a write outcome is unknown, check it before acting again.
- Even in a DM, default to an [office event](0060-office-events-in-the-originating-session.md). The existing scheduler queues a turn in the originating session. For a one-shot or recurring task that needs the [owner's personal account](0037-credentials-follow-the-sender.md), create with `personal: true` in the verified DM. No immediate personal events or fallback to an office event.
- On update or cancellation, the stored record determines the path. `personalSchedule` identifies a personal record; it does not authorize a write. The [turn journal](../../src/runtime/turn-journal.ts) checks the current work against the original binding. Require the original owner and session. Editing publishes a new create-only file, switches journal bindings and cancels queued old fires in one database transaction, then retires the previous file. Cancellation disables the binding and its queued fires before removing the file. Already started work keeps its recovery record. Never convert an office event to personal work or allow a generic file write to replace a protected record.
- Label scheduled input `[EVENT]`, including existing personal schedules. This is not a new message from the owner. Personal delivery and recovery still use the journal, not the office scheduler. Moving personal timers to the office scheduler would require replacing the journal's ownership and replay checks.

## Compatibility

The model no longer gets `schedule_once` or `schedule_periodic`. Existing office routes and personal registrations remain valid. Neither a DM address nor a file's `userId` grants personal tools.

## Migration

No schedule rewrite. Update custom instructions that name the removed tools. Use `event` with `type: "one-shot"` and `at`, or `type: "periodic"`, `schedule` and `timezone`. Request personal access only when needed. Do not recreate active schedules.

## Rollback

Drain work, stop writers and preserve new changes separately. Restore the matching binary and backup. Reconcile schedules and external effects before restarting: a restored timer could repeat completed work. Older builds cannot edit personal schedules through `event`.

## Evidence

The 05:38 → 17:38 regression in `src/test/event-tool.test.ts` initially called the mock office writer for a personal record. After routing by the stored marker it called the verified turn’s writer instead. On Node 26, the tool, prompt and binding tests (`src/test/agent-prompt.test.ts`, `src/test/mikan-tools-bind-run.test.ts` and the event tool suite) went from six failures to 102 passing. The private registration, correction and cancellation tests in `src/test/personal-event-update.test.ts` cover stale ticks and rollback. The DM test in `src/test/queued-message-provider-context.test.ts` verifies that edited reminders reach Pi as events rather than commands. These are local tests, not a live DM retest.

`src/test/run-interruption-journal.test.ts` checks that replacing a file cannot start a queued personal task and that three missed periodic runs produce one notice, not three catch-up runs.

## Removal condition

On 2027-03-31 count active owner-bound schedules. If there are zero, review removing the personal creation option. Keep journal recovery until there are also zero outstanding fires.
