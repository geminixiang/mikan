# The Slack input pipeline

Date: 2026-12-05. Task: make Slack input one path with durable intake and decisions made once, after a design review of an earlier proposal. Decision: [ADR 0036](../adr/0036-slack-input-receipts.md).

## What pi-durable 1.8.0 already gives

| Capability                                          | What it does                                                                                                   | Used?                          | Source                                                                       |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------- |
| `requestId` on `submit`                             | Scoped to a conversation; a known ID returns the existing submission and writes nothing, before the busy check | Yes: the occurrence ID         | README "Persist and Resume"; `dist/harness/submissions.js` `admitSubmission` |
| `tx.submissionByRequest(conversationId, requestId)` | Reads the submission for a request ID inside a commit                                                          | Yes: `SessionStore.hasRequest` | `dist/types.d.ts`                                                            |
| Inbox (`pi.inbox`), follow-ups and steers           | A submission to a busy conversation queues durably                                                             | No                             | README "Busy Conversations"                                                  |
| `admit(tx, draft)`                                  | Admission and the host's own writes in one commit                                                              | No                             | same                                                                         |
| Documents (`defineDoc`)                             | Typed JSON committed with entries; scope `conversation`, `session`, or `task`                                  | No                             | README "Your Own State"; `dist/types.d.ts`                                   |
| `harness.resume()` and continue                     | Continue interrupted work                                                                                      | Already (ADR 0027)             | README                                                                       |

A session-scoped document can hold the receipts. Prototype outside `src/` (`defineDoc` with `scope: "session"`, one map of receipts, SQLite storage, 5,000 receipts):

|                         | Receipts file                                              | Session document                                    |
| ----------------------- | ---------------------------------------------------------- | --------------------------------------------------- |
| One claim, already open | 0.15 ms                                                    | 0.6 ms                                              |
| One claim from cold     | 58 ms to load 20,000 receipts, once per office per process | 7 ms to open, commit, and close with 5,000 receipts |
| Size                    | about 100 bytes per message                                | 680 KB for 5,000 receipts                           |

Speed does not decide it. The file was chosen for what it keeps apart:

- A receipt is written before the Slack acknowledgement for every admitted message, including channel chatter that never runs. As a document, Slack intake depends on the session storage: pi-durable ends the Harness on a storage error (README "Errors"), which would stop the office's intake as well as its runs.
- An office that only ever has chatter has no session storage today. With a document it gets one, written on every message, and `SessionStore.continueInterrupted` scans every storage written in the last 24 hours at startup.
- A week of a busy channel's receipts would be one JSON document; how its checkpoints grow was not measured.
- The benefit a document offers, the receipt and the admission in one commit through `admit(tx, …)`, needs mikan to submit at intake, which it does not (below).

`SlackReceipts` is the only reader and writer of the record, so replacing the file with a document later changes `receipts.ts` and makes its callers asynchronous. The append is synchronous, so nothing runs between the receipt and the acknowledgement.

Why not the inbox: mikan submits with `whenBusy: "reject"` after its own queue, because the input is built at run time (downloads, chat-history sync, thread fork from the parent run, sandbox). A follow-up fixes the content at admission. The loss the inbox would prevent, a message queued when the process stops, is covered by the unfinished receipt (eval E10).

## Findings

| Question                                                   | Answer                                                                                                                                                                                                                                                | Source                                                                                   |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Does a duplicate `requestId` reach the abort in `drive()`? | It did: `drive()` aborted any interrupted run before submitting. A duplicate now asks the session first and continues that run.                                                                                                                       | `src/harness/session.ts`; `src/test/run-request-id.test.ts`                              |
| What does a duplicate get back for an aborted submission?  | The existing one, reported `done`; it is not run again.                                                                                                                                                                                               | `admitSubmission`                                                                        |
| Does the same message get one session across deliveries?   | Yes: `resolveSlackSessionKey(channel, thread)` depends only on the message. The queue key may differ, the session does not.                                                                                                                           | `src/adapters/slack/session.ts`                                                          |
| Is the acknowledgement late on `main`?                     | For a mention, no. For `jev` auto-reply it waits for the model call.                                                                                                                                                                                  | eval E8, E9                                                                              |
| Same-tick join race                                        | On `main` a live message and the join read can both log a message when they overlap in one tick; the fix of 13a5c87f covers the case where the live line is already written.                                                                          | eval E5                                                                                  |
| Does a kill lose a queued message?                         | Yes on `main`; the continued run answers only its own input.                                                                                                                                                                                          | eval E10 (a real process exit)                                                           |
| Can `app_mention` be dropped?                              | No. The manifest subscribes to `message.channels`, `message.groups`, and `message.im`, not `message.mpim`, so a mention in a group DM arrives only as `app_mention`. Both events enter the same path; the receipt makes the second a duplicate.       | `src/adapters/slack/app-config.ts` `BOT_EVENTS`; `src/test/slack-input-pipeline.test.ts` |
| Slack's redelivery                                         | Not measured here: no real Slack overnight. From Slack's documentation, an unacknowledged event is retried about three times within minutes, and a disconnected Socket Mode app gets nothing later. The design does not depend on the exact schedule. | to verify in the Slack E2E                                                               |

Not measured, and what to measure in production: how many `Ignoring redelivered` and `Answering … missed` lines a week of daemon log has, the size of `receipts.jsonl` in the busiest office, and how many `conversations.replies` calls a startup makes.

## Candidates

|                                       | Receipts file (chosen)                | Session document                                               | Log `ts` set       | Ack last, no state |
| ------------------------------------- | ------------------------------------- | -------------------------------------------------------------- | ------------------ | ------------------ |
| Duplicate after restart               | dropped                               | dropped                                                        | dropped, forgeable | decided again      |
| Before the ack                        | one synchronous append, 0.15 ms       | one commit, 0.6 ms open, 7 ms cold                             | read the log       | everything         |
| Queued message after a kill           | resumed                               | resumed                                                        | lost               | redelivery only    |
| Intake when the session storage fails | unaffected                            | stops                                                          | unaffected         | unaffected         |
| New code                              | `receipts.ts`, 158 lines              | a document, storage methods, asynchronous callers; not written | none               | none               |
| New state                             | one file per office, pruned at 7 days | in the session storage of every office with messages           | none               | none               |

Other choices are in the ADR's options table.

## Acceptance eval

`.workspace/v3-input-eval/` (not committed): `SlackMessagingBot` and the conversation runtime with a fake Socket Mode connection, a fake Web API whose history honors `oldest`, `latest`, and `inclusive`, and Pi's faux provider. E10 creates its state in a process that exits mid-run; E12 creates it with `main`.

| Case                                                                                                           | `main` (0437f36a)     | Expected           | After              |
| -------------------------------------------------------------------------------------------------------------- | --------------------- | ------------------ | ------------------ |
| E1 a mention redelivered after a restart: answers; log lines for a handled and an unseen message               | 0; 2 and 2            | 1; 1 and 1         | 1; 1 and 1         |
| E2 one mention as `app_mention` and `message`, both orders: answers, log lines                                 | 1 each, 1 each        | same               | same               |
| E3 a redelivered stop: first run stopped, later run still running, stop log lines                              | yes, yes, 1           | same               | same               |
| E4 a redelivered button tap: runs, log lines                                                                   | 2, 2                  | 1, 1               | 1, 1               |
| E5 join race: earlier messages logged; lines for the message just before the join (already logged / same tick) | yes; 1 / 2            | yes; 1 / 1         | yes; 1 / 1         |
| E6 mentions missed 2 h, 10 min, 5 min ago in one session: answers after restart; all logged                    | 0; yes                | 1, the newest; yes | 1, the newest; yes |
| E7 a thread parent from history is top-level                                                                   | yes                   | yes                | yes                |
| E8 acknowledged while a join read runs; answered only after it                                                 | yes; yes              | same               | same               |
| E9 acknowledged before the Jev judgement; judgements for a message delivered twice                             | no; 1                 | yes; 1             | yes; 1             |
| E10 a mention queued behind a run when the process is killed: answered after restart; continued run            | 0; yes                | 1; yes             | 1; yes             |
| E11 cost: ack of the first message after startup, office with 100,000 log lines and 20,000 receipts            | 152 ms (not profiled) | under 500 ms       | 3 ms               |
| E12 upgrade from `main`'s state: old mention answered again; new mention answered                              | 0; 1                  | 0; 1               | 0; 1               |
