# Messages posted before mikan joined a Slack channel

Date: 2026-12-04. Question from the owner: when mikan is invited into a channel, can it read the channel's earlier messages?

## Findings

| Question                              | Answer                                                                                                                                                                                                                                                                                                      | Source                                                                                                                                                   |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Is it a permission limit?             | No. `channels:history` and `groups:history` let a member bot read the whole channel history, including messages from before it joined. Before it joins, `conversations.history` returns `not_in_channel`.                                                                                                   | Experiment below                                                                                                                                         |
| What did mikan do before this change? | Nothing for a new channel. `backfillAllChannels` runs once at startup and only for offices whose `log.jsonl` exists, reading from the last logged `ts`. A channel mikan was invited into has no log, so its earlier messages were never read; the office log started at the first message after the invite. | `src/adapters/slack/bot.ts`                                                                                                                              |
| Does Slack tell mikan it joined?      | Yes, without a new event subscription: the invite posts a `message` with `subtype: "channel_join"` and `user` set to the bot, delivered through `message.channels` / `message.groups`, which the manifest already subscribes to.                                                                            | Experiment below                                                                                                                                         |
| Rate limits                           | Internal, customer-built apps keep 50+ requests per minute and 1,000 messages per request; the 2025-05-29 limit of 1 request per minute and 15 messages applies to commercially distributed apps outside the Marketplace. A self-hosted mikan is internal.                                                  | [Slack changelog 2025-05-29](https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps/), `slack-platform-apis-2026-10.md` |
| Free plans                            | Slack shows a free workspace only its last 90 days of history; the API returns the same. Nothing to handle.                                                                                                                                                                                                 | Slack plan limits                                                                                                                                        |
| Thread replies                        | `conversations.history` returns top-level messages and thread parents, not replies. The existing backfill has the same gap.                                                                                                                                                                                 | Slack API docs, experiment below                                                                                                                         |

### Experiment (QA workspace, Web API only)

A QA user created a throwaway channel, posted a message, a thread reply, and another message, then invited the bot and the bot read the channel; the channel was archived afterwards.

- Before the invite: `conversations.history` as the bot → `not_in_channel`.
- After the invite: one call, 233 ms, returned both earlier top-level messages, the thread parent with `reply_count: 1`, and the bot's own `channel_join` message (`subtype: channel_join`, `user` = bot).

### Size of a first read

`backfillChannel` reads at most 3 pages of 1,000 messages. On the busiest QA channel: 3,000 messages over 56 days in 1,973 ms, with 300 files attached. Files are downloaded into the office like any backfilled message, one message at a time, so a channel full of files takes longer than the history read.

## Candidates

| Option                                                             | What it takes                                                                                                       | Trade-off                                                                                                                                                                                         |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1. Read when the first event arrives from a channel without a log | Reuse `backfillChannel` with that event's `ts` as the upper bound, before the event is logged                       | Also covers an invite while the daemon was down. Rejected after the real Slack run below: a fresh state directory reads every busy channel mikan is already in.                                   |
| A2. Read when mikan's own `channel_join` message arrives (chosen)  | Reuse `backfillChannel` with the join's `ts` as the upper bound; live log writes for that channel wait for the read | About 30 lines; the earlier messages reach the session through the existing bootstrap (14 days, 200 top-level messages) and `history chat`. Thread replies stay out, as in the existing backfill. |
| B. A tool the model drives to read Slack history                   | A new host tool or a `history` action calling `conversations.history` / `replies`                                   | The model decides what to read, threads included, but it has to know something is there to look for, and every platform needs its own. Not needed while the log already reaches the model.        |
| C. Subscribe to `member_joined_channel`                            | Manifest change synced to every install (ADR 0026)                                                                  | Same data as the `channel_join` message, plus an event to subscribe and handle.                                                                                                                   |

## Decision

A2, recorded in [ADR 0035](../adr/0035-read-channel-history-on-join.md).

## Real Slack runs (local daemon, fresh state directory, QA workspace)

First run, with A1: the new E2E case S-025 (create a channel, post a code name, invite mikan, ask for it) recorded the earlier message (`Recorded 1 earlier messages`), but S-004 in the long-lived QA channel waited 89 s for its reply: the first mention there read 3,000 messages and downloaded 300 files first. Every CI E2E run starts from a fresh state, so A1 would have pushed every case past its reply timeout. S-025 also failed on its own: it read the reply while it was still streaming and then archived the channel under the run (`is_archived`); it now waits for a reply containing the code.

The fix moved to A2 and made `backfillChannel` ignore logged messages newer than its upper bound: a message delivered before the join message would otherwise have made the read start after the join and return nothing. The same fix applies to startup backfill when a live message is logged before it runs.

## Acceptance eval

`.workspace/join-history-eval/join-history.eval.ts`, built from the `mikan-acceptance-eval` references: `SlackMessagingBot` and the conversation runtime with a fake Socket Mode connection, a fake channel whose `conversations.history` honors `oldest`, `latest`, and `inclusive`, and Pi's faux provider. Baseline is `main` at the start of the change (`0ae9d096`). J6's state is written by `main` with timestamps in the past, as a real log's are; with timestamps after the reader's startup it measured an artifact of the eval's clock.

| Case                                                                                                                | Baseline (main)  | Expected                               | After                 |
| ------------------------------------------------------------------------------------------------------------------- | ---------------- | -------------------------------------- | --------------------- |
| J1 invite, then a first mention: earlier messages in the model's first context / in the log                         | 0/3, 0/3         | 3/3, 3/3                               | 3/3, 3/3              |
| J2 invite with nobody speaking: earlier messages in the log; join line logged; model calls                          | 0/3; no; 0       | 3/3; no; 0                             | 3/3; no; 0            |
| J3 guard: restart recovers messages missed while down; Slack history reads for a later mention                      | yes; 0           | yes; 0                                 | yes; 0                |
| J4 guard: first DM answered                                                                                         | yes              | yes                                    | yes                   |
| J5 cost: invite into 3,000 earlier messages, then a mention: ms to first model call; log lines; first context chars | 54 ms; 2; 35,475 | under 1 s; 3,002; bounded by bootstrap | 163 ms; 3,002; 62,075 |
| J6 upgrade: channel logged by main, read by the change: history reads for a mention; re-read from start             | 0; no            | 0; no                                  | 0; no                 |
| J7 guard: fresh state in a channel mikan was already in, a mention: Slack history reads                             | 0                | 0                                      | 0                     |

J5's context grows by about 27,000 characters because the bootstrap seeds up to 200 of the earlier top-level messages from the last 14 days; that is the improvement, bounded by the existing limits. Accepted: a message sent right after an invite waits for the history read and its attachments' downloads before it is logged and run.

Real Slack after the change (local daemon, fresh state, QA workspace): S-025 passed in 6.2 s, and S-004 in the long-lived QA channel passed in 3.0 s, down from 89 s under A1.

## Thread replies (2026-12-04, after release 1.6.0)

The first production channel that asked for its history (a channel created two days earlier) held 127 messages, 96 of them thread replies, 11 threads in all. The join read had recorded only top-level messages and thread parents. The join read now also calls `conversations.replies` for each thread parent with `reply_count > 0`, newest first, at most 200 threads (`JOIN_THREAD_LIMIT`), after the top-level read resolves, so messages sent meanwhile wait only for the top-level read. The busiest QA channel has 1,530 threads; at `conversations.replies`' tier 3 limit (about 50 calls a minute) reading all of them would take about half an hour, which the limit avoids. Rate-limited calls are retried by the Slack SDK's default retry policy. The startup backfill is unchanged: it still reads top-level messages only.

## Race with live events (2026-12-04)

The Slack E2E in CI failed S-025 in two of four runs. The join logs added for this showed the cause: the join read reported `Read 0 messages before the join (after <ts>)` where `<ts>` was the thread reply the test had posted 200 ms before the invite. Slack decides whether to deliver an event when it dispatches it, so a message posted just before the invite can reach mikan as a live event, after it became a member and before its own join message, and be logged first. Starting from the newest logged message then skipped everything older. Locally the round trip was slow enough that the order never flipped. The join read now ignores the log when choosing where to start and relies on the `ts` check against logged messages; a rejoin rereads up to 3,000 messages and records only the missing ones.
