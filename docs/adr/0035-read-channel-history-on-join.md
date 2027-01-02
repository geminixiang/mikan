---
status: accepted
---

# Read a Slack channel's history when mikan joins it

When mikan joins a Slack channel, the adapter reads the channel's messages from before the join into the office log. The trigger is the `channel_join` message Slack posts as the bot when someone invites it.

## Context

An invited mikan saw only what was posted after the invite: startup backfill then read only channels that already had a log. The scopes mikan has (`channels:history`, `groups:history`) already let a member read the whole channel, so people asked mikan about a discussion it could have read and it answered that it had nothing.

## Decision

- On the bot's own `channel_join`, [the adapter](../../src/adapters/slack/bot.ts) checks the installation, membership and channel before reading history with the join timestamp as the exclusive upper bound. One join read runs per channel at a time. Live message handling waits for it.
- Join and startup reads request up to three pages of 1,000 top-level messages and read replies for up to 200 threads. They import text, not attachment downloads. [The host](../../src/office/installations.ts) checks the binding before and after fetching and skips timestamps already in the log, except synthetic slash rows marked `slash_command`. A live message logged just before the invite must not hide older history.
- The `history` tool's `chat` action searches the host log. [ChatHistorySync](../../src/sessions/chat-history-sync.ts) selects eligible messages, respects existing reset markers, deduplicates and excludes the trigger and later queued events. Pi owns compaction. The former 14-day, 200-message bootstrap window is gone; Slack acquisition limits are separate.

## Options considered

| Option                                                        | Why not                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Read when the first event arrives from a channel with no log  | Measured on a real Slack run: a fresh state directory read a busy channel mikan had long been in (3,000 messages, 300 files) before the first mention, and the reply took 89 s. Every Slack E2E run starts from a fresh state, as does a new deployment in channels it already belongs to. |
| A tool the model calls to read Slack history                  | The model has to know there is something to read; the log already reaches it.                                                                                                                                                                                                              |
| Subscribe to `member_joined_channel`                          | The `channel_join` message carries the same fact on an event mikan already receives.                                                                                                                                                                                                       |
| Read only the former bootstrap window (14 days, 200 messages) | The log also serves `history chat`; reading 3,000 messages takes about 2 s.                                                                                                                                                                                                                |

## Consequences

- An invitation makes earlier messages available to the model, not as a mounted log in the sandbox. People who wrote them before the invite did not write them to mikan.
- Thread replies matter: in the first channel that asked for this, 96 of 112 messages were thread replies. Startup reads threads too ([ADR 0036](0036-slack-input-receipts.md)).
- A mention sent while the join read runs can wait for it. No new scope, event subscription, setting, or state.

## Removal condition

Checked on 2027-03-31 from the production daemon log: count the offices that imported earlier messages on join since the release and, among them, the ones mikan was later asked in. If fewer than five offices were asked in, remove the join read. The remaining path is pasting or linking the messages for mikan.
