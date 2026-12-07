# src/sessions

Each office keeps its sessions in one pi-durable SQLite storage, `Office.sessionsPath`, under the office's State dir, which no sandbox sees (ADR 0016, ADR 0018). The top-level session is the storage's root conversation; every other session is a conversation that the `mikan.sessions` document maps from its session key, and lineage is pi-durable's fork parent.

A session's name is its `mikan.session` document (a document written before 2026-11-23 may also hold a `run` field, which nothing reads), and host bookkeeping entries are `mikan.custom` entries.

## Keeping up with Pi

Pi owns entries, commits, compaction, recovery, forks, and resets; mikan owns Office paths, platform history, and resource lifetime.

All sessions of an office share one Harness, opened by the first `SessionStore` and closed by the last, because one process owns a storage. Its models, settings, and execution environment are late-bound, so stores opened before a run can read and write bookkeeping without a model; each run binds its own models and environment to its conversation. Entry IDs are qualified with the session ID because durable IDs number the whole storage.

pi-durable's public `ProviderDoc` owns the provider-facing identity, which is distinct from the mikan session ID in the index. Generation and compaction carry it as request `sessionId`; the shared model catalog finds the matching active binding rather than relying on message-object identity. One bindings map owns both lifetime and routing; no second owner index must be kept in sync.

`compaction-summary.ts` recognizes the user message pi-durable wraps a compaction summary in; the wrapper text is not exported upstream, so `harness-runner.test.ts` checks it against a real compaction.

## Contracts

- `ChatHistorySync` reads the platform `log.jsonl`, skipping malformed lines and coalescing consecutive bot chunks that share a `ts`, because one streamed response is logged in pieces.
- `session-key.ts` owns the session-key grammar. Nothing else may split on `:`, and conversation ids never contain `:`.
- Opening an office storage aborts every unfinished ownerless task before anything is submitted, because the first submission resumes work in all conversations, and an unbound run fails silently ("Provider request has no active session binding"). `SessionStore.continueInterrupted` is the one exception (ADR 0027): it opens an office whose storage changed in the last 24 hours without aborting, keeps the interrupted runs of sessions it can name, aborts the rest, and holds the storage open until every kept session has bound through `continueInterruptedRun`; only then does it call `harness.resume()`. Until then every other submission in that office waits (`whenContinued`), and after 60 seconds the runs still unbound are aborted and the rest continue.
- A conversation owned by a task of a session (a subagent's child, ADR 0031) uses its owner's binding: its model requests and its execution environment are found through the owner, recorded when the child is created and again when a restart keeps it. A restart keeps a child only when its owner is being continued; the lookup is one hop because a child cannot own another. The office storage also holds the pool that limits how many children run at once (`MAX_OWNED_CONVERSATIONS`), because it is the one object every runner of an office shares.
- A storage written before task threads were removed (ADR 0032) can hold `mikan.task-anchor` tasks, conversations owned by them, and `mikan.control_input` entries. Nothing registers or reads them: an anchor is a `background` task, which the abort above skips, its conversation is found through the session index like any thread session, and the entry is an unknown custom entry.
- A run appends a `mikan.run_cause` entry with the message that started it and the platform user it acts as (`userId`; entries written before 2026-12-05 have none), and the platform logs its answer with `replyTo` (that message) and `sessionKey`. A new thread whose root is such an answer, or the message it answers, forks the cause session at that run's last answer (`SessionStore.forkRun`); any other thread starts from its root and its replies. Fork lineage is the thread's parent.
- Messages and their sync cursor share one Pi commit, so a failed batch leaves neither behind. Earlier history entries have no IDs; if a rebuild removes their cursor, their IDs cannot be recovered from text safely and may replay. Bot records without run metadata retain the existing text-based answer matching.
- Another process must not open a live office storage: one process owns it. Read a copy made with SQLite's backup API, as the Slack E2E does.
