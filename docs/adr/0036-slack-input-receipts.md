---
status: accepted
---

# One Slack input path: a receipt, one decision, a request ID

Slack normalizes live and historical messages the same way. A live message has one occurrence ID across deliveries. Host receipts distinguish redelivery from a new request; reading chat history does not authorize a new turn.

## Context

Slack input was four scripts in `src/adapters/slack/bot.ts`: the `app_mention` handler, the `message` handler, the startup backfill, and the join read. Each had its own admission rules and its own duplicate check. Found on 2026-12-04, each in production or CI:

- A redelivered message older than the daemon's start was logged and never answered: the duplicate check was an in-memory set, and a `startupTs` filter stood in for it after a restart.
- `app_mention` and `message` arrived for one mention and were told apart by two handlers with different dedup keys.
- A button tap was named `action:${Date.now()}`, so a redelivered tap ran twice.
- A thread parent read from history carried `thread_ts == ts` and was logged as a reply (327 lines, 49 offices), because history and live translated messages separately.
- Slack was acknowledged only after the auto-reply judgement, a model call.
- A message queued behind a run when the process stopped was lost (ADR 0027), and a mention sent while mikan was down was recorded and never answered.

## Decision

1. **One translation.** `normalizeSlackMessage` in [`input.ts`](../../src/adapters/slack/input.ts) serves live events, history and thread replies. A thread parent is top-level everywhere. Both `app_mention` and `message` name the same occurrence.
2. **Occurrence IDs.** A message is `slack:<channel>:<ts>`. An action uses `slack:<channel>:action:<action_ts>` with `trigger:<trigger_id>` as the fallback for a missing or invalid timestamp. Scheduled events, job notices and continuations have separate IDs.
3. **Host-only receipts.** [SlackReceipts](../../src/adapters/slack/receipts.ts) records sightings and changes in `slack-receipts/<installation>/<channel>.jsonl`, pruned after seven days. Chat logs are not a duplicate check.
4. **Acknowledge promptly.** The [Slack handler](../../src/adapters/slack/bot.ts) acknowledges before claiming the receipt, not after a durable write. Acknowledgement does not prove that work was admitted.
5. **Decide once.** `decideSlackInput` distinguishes run, stop, record and the `jev` auto-reply judgement. Only a live message can request a stop.
6. **Submit under the occurrence ID.** The adapter sets the request ID from the input, not from the time the handler ran.
7. **Check unfinished receipts.** A redelivery can reclaim an unfinished receipt from a previous process. For a resumed run decision, check the request state before dispatch. Recovery of admitted work belongs to [ADR 0027](0027-interrupted-runs-continue-after-restart.md).
8. **Startup history includes thread replies.** Like [join history](0035-read-channel-history-on-join.md), backfill appends unseen messages to the host log. It does not automatically answer the newest missed mention.

### 2027-01-02 · Recover intake before admission

The decision and the inbox append are separate writes. On redelivery, check the original submission before dispatch. For unseen work, look for the inbox entry in the pinned log and append it only if absent. Release a failed claim for redelivery only during preparation, not after handing work to the queue. This requires no scan on first delivery. Recording a message without running it is still a valid decision.

A slash command uses a local clock for display and a distinct action identity for dispatch. New slash rows carry `subtype: "slash_command"`; they cannot stand in for native messages with the same timestamp. Do not store the trigger ID in chat history. Older rows lack this distinction: a slash command and a literal message can have the same timestamp, user and command text. Continue to respect [ADR 0035](0035-read-channel-history-on-join.md) for unmarked historical rows rather than guessing from text or changing deduplication for edited messages. A native row colliding with a pre-upgrade slash timestamp can therefore be absent from history. The inbox is not submission authority.

## Considered Options

| Option                                                                         | Why not                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Receipts as a session-scoped pi-durable document in the office storage         | A prototype claimed in 0.6 ms on an open Harness and in 7 ms including open and close, against 0.15 ms for the append. It also made intake depend on session storage for messages that never start a turn. |
| Submit at intake as a pi-durable follow-up (`pi.inbox`) and drop mikan's queue | The run's input is fixed at admission, but mikan prepares it at run time (attachments, chat-history sync, the sandbox, the thread fork).                                                                   |
| Keep the log's `ts` set as the duplicate check                                 | A history entry cannot tell us whether a turn was admitted or completed.                                                                                                                                   |
| Store the normalized message in the receipt and replay it                      | Duplicates message text in a second host file. History import is not authority to replay a request.                                                                                                        |
| Ack last, rely on redelivery, no state                                         | Slack redelivers for a few minutes and not at all to a disconnected app; the decision would be made again for each delivery, and a stop replayed.                                                          |

## Consequences

- A duplicate live delivery does not start another turn while the receipt is retained. An unfinished request and a historical message are different cases.
- A tap's log timestamp identifies the Slack action, not the local clock. The same person tapping twice can send two distinct messages.
- The [input pipeline](../../src/test/slack-input-pipeline.test.ts) and [receipt tests](../../src/test/slack-receipts.test.ts) exercise these boundaries.

## Removal condition

Checked on 2027-03-31 from the production daemon log since the release:

- The original threshold of under five `Answering <ts>, missed while mikan was not running` lines concerned automatic missed-mention replies. That path is no longer part of startup backfill.
- Count `Ignoring redelivered` lines and offices with an unfinished receipt that later ran. If both are zero, Slack never redelivered and nothing was resumed: replace the receipt file with the in-memory set it replaced and keep `normalizeSlackMessage`, the `action_ts` ID, and the `requestId`.
