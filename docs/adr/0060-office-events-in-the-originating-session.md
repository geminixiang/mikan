---
status: accepted
---

# ADR 0060: Office events run in the session that created them

2026-12-31. Supersedes ADR 0051. A reminder requested in a thread should continue that discussion, not start from an empty transcript or publish the answer to the parent channel. A person following up in the same session should see the result without having to find a separate run in `history`.

## Decision

- The host captures the current chat session when the `event` tool creates an office event. Store the conversation ID and, only for a scoped session, `thread`: the platform session suffix, not a full key. Discord message replies instead store the suffix in `parentMessageId` to distinguish them from native threads. The agent cannot choose a target. An update keeps the original route, even when made elsewhere in the office.
- The [scheduler](../../src/events/scheduler.ts) sends immediate, one-shot and periodic events through the same [registered notice](../../src/runtime/registered-notice.ts) path. Each is a system notice (`EVENT`), not a message from the requester. Queue it alongside human turns in that session, run one turn at a time and reply there. A tick identifies an occurrence, not a new session.
- Sharing context does not share authority. Computer-wide access (including linked GitHub and approved registry reads) remains available to processes on that computer. Neither `userId` in a file nor the last speaker supplies credentials. Keep scheduled tool checks separate from live admission. Require a new [Metabase approval](0053-team-metabase-reads.md) even at the top level: approving a task with an empty history did not approve running it with chat and earlier tool results in context. Bind the v2 hash to the destination including the thread when present. The hash cannot vouch for the transcript.

## Trade-offs

ADR 0051 isolated each tick to limit prompt cost and queue delays. Its synthetic upgrade rehearsal counted 1 message in an isolated request versus 18 with history. We accept that frequent reports add context until compaction and can delay people or be delayed by them. A separate session per schedule would still miss intervening discussion. Forking at each tick would copy context without putting the results back in the original session.

## Compatibility

Files without either destination suffix still target the top level. Never infer an old target from the requester or recent messages. Existing `event-run-` sessions remain separate and readable through `history`; preserve their recorded recovery routes and never interpret the reserved suffix as a platform thread. Do not change notice IDs or admit a tick again on restart. Job notices and personal DM schedules in the [turn journal](../../src/runtime/turn-journal.ts) keep their own delivery paths. [ADR 0061](0061-one-event-tool.md) uses the same `event` tool for office events and personal schedules.

## Migration

No event file rewrite or history merge. Cancel and recreate an event in the intended thread to move it there. Old Slack Metabase hashes no longer grant access. Schedules still run; [review and reapprove](../testing/team-metabase.md#allow-a-recurring-schedule) each trusted definition before expecting a new tick to read Metabase. Reapproval does not authorize an older pending tick.

## Rollback

Disable thread, topic and Discord message-reply timers before downgrading. Older builds ignore `thread` and `parentMessageId` and can post at the top level. Drain work, stop writers and preserve new data separately. Restore the matching pre-upgrade backup and binary. Review restored schedules and grants, including any old hashes that would be valid again, and reconcile external effects before restarting.

## Evidence

`src/test/scheduled-run-session.test.ts` and `src/test/loop-journey.test.ts` exercise the session and queue with a scripted model. `src/test/schedule-definition.test.ts` checks the definition hash and operator output. `src/test/team-metabase-run.test.ts` exercises scheduled tool admission separately from live work.

## Removal condition

Review on 2027-03-31. Retire legacy `event-run-` handling only when supported office histories and pending recoveries contain zero references to those keys. Revisit queueing if measured delays prevent timely reminders or human replies.
