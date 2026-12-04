---
status: accepted
---

# Read a Slack channel's history when mikan joins it

When mikan joins a Slack channel, the adapter reads the channel's messages from before the join into the office log. The trigger is the `channel_join` message Slack posts as the bot when someone invites it.

## Context

An invited mikan saw only what was posted after the invite: startup backfill reads only channels that already have a log. The scopes mikan has (`channels:history`, `groups:history`) already let a member read the whole channel, so people asked mikan about a discussion it could have read and it answered that it had nothing. [docs/research/slack-join-history-2026-12.md](../research/slack-join-history-2026-12.md) has the experiment, the candidates, and the acceptance eval.

## Decision

- On its own `channel_join` message, `readHistoryOnJoin` in `src/adapters/slack/bot.ts` runs the existing `backfillChannel` with the join's `ts` as the exclusive upper bound. It reads the newest 3,000 top-level messages before the join, with their attachments, whatever the log already holds, and skips messages already logged by `ts`: a message posted just before the invite can arrive as a live event before the join message and be logged first, so starting from the last logged message missed everything older (found by the Slack E2E in CI, 2026-12-04). A failure is logged and nothing else changes.
- While the read runs, every live path that writes the channel's log waits for it: a human message (through `logUserMessage`, which the run already awaits) and an external bot's message. One read runs per channel at a time.
- The startup backfill starts from the newest logged message older than its upper bound (startup). Before, it started from the newest logged message, so a message logged after the bound, by an event delivered before startup backfill ran, made it read nothing.
- The earlier messages reach the model through what already reads the log: the session bootstrap (last 14 days, at most 200 top-level messages, sorted by time) and the `history` tool's `chat` action.

## Options considered

| Option                                                       | Why not                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Read when the first event arrives from a channel with no log | Measured on a real Slack run: a fresh state directory read a busy channel mikan had long been in (3,000 messages, 300 files) before the first mention, and the reply took 89 s. Every Slack E2E run starts from a fresh state, as does a new deployment in channels it already belongs to. |
| A tool the model calls to read Slack history                 | The model has to know there is something to read; the log already reaches it.                                                                                                                                                                                                              |
| Subscribe to `member_joined_channel`                         | The `channel_join` message carries the same fact on an event mikan already receives.                                                                                                                                                                                                       |
| Read only the bootstrap window (14 days, 200 messages)       | The log also serves `history chat`; reading 3,000 messages takes about 2 s.                                                                                                                                                                                                                |

## Consequences

- Messages posted before mikan joined are in the office log, so they reach the model and the office's sandbox. People who wrote them before the invite did not write them to mikan; inviting mikan is the act that shares them, as reading the channel is for a person who joins.
- Replies of earlier threads are read after the top-level messages, in the background, for at most the 200 newest threads (`JOIN_THREAD_LIMIT`); messages sent meanwhile do not wait for them. Production evidence (2026-12-04): in the first channel that asked for this, 96 of 112 messages were thread replies. The startup backfill read top-level messages only until [ADR 0036](0036-slack-input-receipts.md).
- A mention sent while the read and its downloads run waits for them. A channel with many files can take a minute.
- A channel mikan joined while the daemon was down is not read; its log starts at the first message after startup, as before.
- No new scope, event subscription, setting, or state.

## Removal condition

Checked on 2027-03-31 from the production daemon log: count the offices with a `Recorded N earlier messages` line since the release and, among them, the ones mikan was later asked in. If fewer than five offices were asked in, remove `readHistoryOnJoin`. The remaining path is pasting or linking the messages for mikan.
