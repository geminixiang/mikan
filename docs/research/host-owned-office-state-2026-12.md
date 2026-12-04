# Host decisions that read the office directory (2026-12)

ADR 0016 says the host never reads configuration from an agent-owned path and keeps the records it relies on in the State dir. The office directory, `log.jsonl` included, is mounted read-write into the office's sandbox. Four host decisions still read it. This page records what each one read, what the host already owns that can replace it, the choices, and the tests.

Sources: `src/adapters/slack/bot.ts`, `src/adapters/slack/tool-pack.ts`, `src/adapters/github/bot.ts`, `src/settings/index.ts`, `src/sessions/session-store.ts`, `src/harness/runner.ts`, `src/office/index.ts` at `a5eeba15`; ADRs 0014, 0016, 0018, 0027.

## The four decisions

| #   | Decision                                           | Read on `main`                                                                           | What a sandbox write does                                                    |
| --- | -------------------------------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 1   | Which messages `slack_blockkit` may replace        | The last `log.jsonl` line with that `ts`, when it has `slackBlocks` and the run's thread | A forged line lets the model replace any message mikan posted in the channel |
| 2   | Slack auto-reply mode                              | Whether `auto-reply.jev` or `auto-reply` exists in the office directory (`existsSync`)   | `touch auto-reply` makes mikan answer every message in the channel           |
| 3   | The user a run continued after a restart acts as   | The last human `log.jsonl` line of the session, else of the office                       | A forged line makes the continued run act as another person                  |
| 4   | Whether GitHub answers a comment without a mention | Whether `log.jsonl` exists                                                               | Not reachable from a sandbox of that office alone, see below                 |

Decision 4 is true only after mikan was triggered in that issue, which is also the first time the office has a sandbox, so the office's own agent gains nothing. It is still a host decision on a file the host does not own, and a link or a file placed there by an operator mistake or a later mount change would flip it, so it moves with the others.

## What the host already owns

| Need                       | Existing host-only record                                                                                       | Enough?                            |
| -------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| Auto-reply mode            | The conversation's `settings.json` (`conversationSettingsPath`, `rewriteSettingsFile`), already holding `slack` | Yes, one new key `slack.autoReply` |
| User of an interrupted run | The `mikan.run_cause` entry every run appends to its Pi session before it starts (`{ messageId }`)              | Yes, with one new field `userId`   |
| GitHub participation       | The office registry: `Office.ensure()` records the office before `appendOfficeLog` creates the log              | Yes, nothing new                   |
| Block Kit ownership        | Nothing. The session holds the tool result text with the `ts`, but ownership is per thread, not per session     | No, one small file is added        |

Checked against the code:

- `appendOfficeLog` calls `office.ensure()` before appending, and `ensure()` writes the registry before creating the directory, so "the office is registered" is true exactly when "the log exists" was. The other callers of `ensure()` are `saveIncomingAttachments`, `resolveWorkspaceProjection` (a run, or the Admin portal for an office that already has a directory), and migration `0005`, all after a trigger. An unmentioned comment in an unknown issue reaches none of them, and a first-contact `stop` logs nothing. `github-bot.test.ts` "unmentioned comments, assignments to others, and a first-contact stop record no participation" asserts the registry stays empty after such events and that a later unmentioned comment is still ignored.
- A continued run appends its own `mikan.run_cause` (`runPreparedTurn` appends before `driveSession`), so a run interrupted twice still finds a user: the continuation records the one it was given.
- `resolveConversationSettings` spreads the conversation's `slack` object over the global one. A conversation that stored only `slack.autoReply` would therefore have hidden the global `slack.replyMode`. `normalizeSettingsConfig` now copies only `replyMode` into `AgentConfig`; `settings.test.ts` holds it.
- The Admin portal never read or wrote the auto-reply markers (its Settings pane only names the feature), and it writes `slack.replyMode` through `patchSettingsConfig`, which merges into the existing `slack` object and so keeps `autoReply`.

## Choices

### Block Kit ownership

| Option                                                                   | New state           | Cost of a check                | Verdict                                                                                                                                       |
| ------------------------------------------------------------------------ | ------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `slack-blockkit.json` in the office's State dir, `ts` to thread (chosen) | One file per office | Read one small file            | Smallest change that keeps the rule "the thread it was posted to"                                                                             |
| Find the tool result in the Pi session                                   | None                | Read every record of a session | Ownership would follow the session, and a click in a thread may run in another session than the one that posted; needs `ts` in tool `details` |
| Ask Slack for the message and check metadata the tool attached           | None on the host    | One Web API call per update    | Cannot be verified without a real workspace; old messages carry no metadata either                                                            |
| Keep the log and sign each line                                          | A key               | Read the whole log and verify  | Keeps the 51 MB read and adds key handling                                                                                                    |

The tool pack keeps its in-memory set for messages posted by the same runner; the file answers after a restart or for another runner of the same thread.

Legacy `slackBlocks` lines are not imported into the new record, because a forged line cannot be told from a real one. Cost: a Block Kit message posted before the upgrade cannot be replaced by the tool any more. Its buttons stay visible and still deliver clicks; the model can post a new message.

### Auto-reply

`slack.autoReply: "on" | "jev"` in the conversation's settings, absent for off. It is read only from the conversation file, like `office.visibility`: a global value would make mikan answer every message in every channel, which nobody asked for. A global `slack.autoReply` is reported at startup with the other ignored keys (`findUnusedSettings`).

`mikan migrate` step `0015-host-owned-office-state` moves the markers. It cannot tell a marker `/pi-auto-reply` wrote from one an agent created before the upgrade, so it moves both; the dry run lists every conversation it turns on, and that list is what an operator should read before applying. A marker that is not a regular file is reported and left, since the host never wrote one as a link (ADR 0016 rule 2).

### The user of a continued run

`userId` joins `messageId` in `mikan.run_cause`. Alternatives: a State-dir file per run (new state, a second place to keep in step with the session) or keeping the log as a fallback for old entries (keeps the hole). Without a fallback, a run interrupted by the very restart that installs this change has no `userId` and continues with an empty platform user, as `main` already did when the log named nobody. That happens once per deployment of this change.

### GitHub participation

The registry, read through the existing `listRegisteredOffices`. The alternative `existsSync(office.sessionsPath)` is one line shorter but becomes true only when the first run opens its session, so a second comment arriving while the first trigger is still queued would be ignored and the issue context logged twice.

## Cost

Read and parse of files shaped like production's largest, Node 26 on the development machine, mean of repeated calls:

| Check                               | `main`                             | After                                                 |
| ----------------------------------- | ---------------------------------- | ----------------------------------------------------- |
| Block Kit ownership                 | 74 ms (read and parse a 51 MB log) | 0.12 ms (a record of 1,000 messages)                  |
| Auto-reply, per unaddressed message | 0.001 ms (two `existsSync`)        | 0.008 ms (read and parse `settings.json`)             |
| GitHub participation, per comment   | under 0.001 ms (`existsSync`)      | 0.05 ms (a registry of 306 offices)                   |
| User of a continued run             | read the whole log once per office | read the session's records once per continued session |

`slack-blockkit.json` grows by about 40 bytes per posted message and is never trimmed. What to measure in production after a month: the largest such file, and how often `slack_blockkit` is refused with "can only update messages posted by this tool" for a `ts` older than the deployment.

## Tests

Each forge test writes the sandbox-writable file and asserts the host ignores it. All four fail on `a5eeba15`.

| Decision                | Test                                                                                                          | On `main` |
| ----------------------- | ------------------------------------------------------------------------------------------------------------- | --------- |
| Block Kit ownership     | `slack-bot.test.ts` "a log line claiming a Block Kit message does not make it updatable"                      | fails     |
| Auto-reply              | `slack-bot.test.ts` "an auto-reply / auto-reply.jev file in the office directory does not turn auto-reply on" | fails     |
| User of a continued run | `slack-run-control.test.ts` "a continued run acts as the user who started it, whatever the log says"          | fails     |
| GitHub participation    | `github-bot.test.ts` "a log file in the office directory does not make a conversation participating"          | fails     |

## Not changed here

Other host code still reads `log.jsonl` as information, not as a decision about authority: chat history sync into the session (including which session a new thread forks from), the Jev context for auto-reply `jev` mode, and backfill deduplication. A forged line can change what the model or Jev is told, which the agent can also do by writing memory; the input pipeline rewrite and the log migration own those paths.
