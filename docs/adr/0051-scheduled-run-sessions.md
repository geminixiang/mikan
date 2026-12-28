---
status: accepted
---

# ADR 0051: Each periodic office event starts its own session

Date: 2026-12-27

In 1.8 a periodic event ran in a session of its own: the model saw the event text and nothing else. Early 2.0 betas moved scheduled notices into the main session. An upgrade rehearsal from the `1.8.0` tag measured the difference on one synthetic conversation: the model request for the same reminder held 1 message on 1.8 and 18 on 2.0. Each run also appended its prompt, tool calls and answer to the main session, so an hourly report made every later question in that channel carry all earlier reports until compaction, and a run competed with people's turns in the same queue. Event text must be self-contained.

## Decision

1. **Each periodic office event runs in a new side conversation.** [The scheduler](../../src/events/scheduler.ts) registers each tick under `<conversationId>:event-run-<tick in ms>-<encoded event name>`. This is an ownerless conversation in [the office storage](0018-one-durable-storage-per-office.md), never forked from the main session or reused. One-shot and immediate office events use the main session. Job notices keep their originating session. Personal schedules in the [private turn journal](../../src/runtime/turn-journal.ts) stay in the originating DM or DM thread.
2. **The reserved suffix is not a platform thread.** `platformThreadOf` in `src/sessions/session-key.ts` returns no thread for it. The answer and any restart or stop notices go to the top level of the original conversation, as before.
3. **The answer is recorded as that session's answer.** After the platform confirms the post, the host appends it to the office chat history with the platform message ID and the run's session key. Chat sync already leaves another session's answers out of the main session, and history backfill already skips a message ID it has. The `history` tool reaches the run through `sessions`, `search`, `read` and `chat`; the listing names it `scheduled run <event name>`.
4. **It shares the office's Computer and files and has its own queue.** A run no longer waits for, or delays, a person's turn in the main session; it runs beside it, as a thread does. Two schedules due at the same time run side by side.
5. **A tick is still admitted once.** The notice ID (registration and tick) is unchanged, so a restart does not run a tick again. A run interrupted by a restart continues on platforms that continue interrupted runs and is aborted on the others, like any other session.
6. **`stop` at the top level of a conversation also stops its running periodic runs**, with one Stopping/Stopped notice. `stop` in a thread stops only that thread. `/compact` keeps acting on the session it is sent in; a periodic run's session has one run and is never compacted by command.
7. **Nothing removes these conversations.** They accumulate in the office storage like threads. `mikan office sessions` lists them and `mikan office storage` shows the size.

## Considered Options

- **One session per schedule.** Keeps continuity between runs of one report, but its context and cost grow with every run, one bad run steers the following ones, and it is a third kind of session with its own compaction question.
- **Fork the main session at each tick.** Uses `Conversation.fork()`, but carries the whole main history into every run, which is the cost this decision removes.
- **Post a root message and run in a real platform thread under it.** Every thread mechanism would apply unchanged, but the result moves out of the channel's top level, and Telegram DMs and groups without topics have no threads.
- **Keep the main session.** No change, at the measured cost above.

## Compatibility

The session-key grammar is unchanged: a conversation ID, `:`, and a suffix. `event-run-` is reserved as a suffix prefix; no platform issues thread IDs of that shape. `src/test/compatibility-v2.test.ts` is untouched. Schedule files, their location and the notice IDs in the run journal do not change. Periodic turns that 2.0 betas already wrote into a main session stay there. A model that relied on an earlier report being in context now has to use the `history` tool, as on 1.8.

## Migration

None. The first tick after the upgrade uses the new key.

## Rollback

An earlier 2.0 build reads the same storage. It lists the side conversations as threads in `history`, runs later ticks in the main session again and treats an interrupted one as a Slack thread whose root does not exist, so its restart notice fails; let periodic runs finish before stopping the newer build. No state conversion is needed.

## Evidence

`src/test/scheduled-run-session.test.ts` runs the real runner with a scripted model: the periodic request holds the event text and none of the main session's turns, the next main-session request holds none of the periodic run, the answer is posted at the top level, the chat history line carries the message ID and the run's session key, `history` finds it, a one-shot stays in the main session, and a top-level `stop` ends a running periodic run. `src/test/session-key.test.ts` covers the key. A synthetic Telegram rehearsal against the built daemon is recorded with the upgrade rehearsal logs; no real platform was used.

## Removal condition

Checked on 2027-06-30: if side conversations from periodic runs hold more than 50 percent of the bytes of any office storage, add retention before raising any schedule frequency. Replace the reserved suffix if pi-durable offers a public "run once in a fresh conversation" call.
