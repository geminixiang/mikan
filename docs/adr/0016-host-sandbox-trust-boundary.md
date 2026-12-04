---
status: accepted
---

# The host never trusts what the agent can write

The agent is untrusted: it follows instructions from issues, web pages, files, and messages that nobody vetted. A managed sandbox confines it to its own Conversation office. The mikan host process holds much more: every platform and model credential, every office's data, and every vault. The boundary is only as strong as the host code that touches files the agent can change.

## Context

The office directory is mounted read-write into the sandbox, so the agent can replace any entry in it, including with a symbolic link. The office directory itself is a mount point and cannot be replaced from inside the sandbox; entries below it can.

Some host code has treated entries in the office directory as host-owned: it appended to them, rewrote them, followed paths stored in them, or ran programs whose behavior they configure.

## Decision

1. **The host never executes in agent-owned paths.** No host process runs with an agent-owned working directory or reads configuration from one. Operations on repositories the agent works in, such as Git, run inside the sandbox.
2. **The host never follows links in agent-owned paths.** When it reads or writes a file directly inside the office directory, such as the conversation log or `MEMORY.md`, it opens that file without following a final symbolic link and requires a regular file. It writes new files below the office directory only after confirming that no directory on the path is a link.
3. **Records the host rewrites live in the State dir.** Session files move out of the office directory and are not projected into sandboxes. Paths stored inside them are never opened.
4. **No host decision reads an agent-owned path** (added 2026-12-05). Whether mikan answers, whom a run acts as, and which messages a tool may change are decided from the State dir or the Pi session, never from a file in the office directory.

The conversation log stays in the office directory, where the agent searches it. The agent can alter its own copy, so the log is information for the model and never evidence for the host. This ADR first said that altering the log "grants nothing it could not already do by writing memory"; that was false while four decisions read the office directory:

| Decision                                         | Read from the office directory          | Now read from                                                                    |
| ------------------------------------------------ | --------------------------------------- | -------------------------------------------------------------------------------- |
| Which messages `slack_blockkit` may replace      | a `slackBlocks` line in `log.jsonl`     | `slack-blockkit.json` in the office's State dir, written when the tool posts     |
| Slack auto-reply mode                            | `auto-reply` and `auto-reply.jev` files | `slack.autoReply` in the conversation's `settings.json`                          |
| The user a run continued after a restart acts as | the last human line in `log.jsonl`      | `userId` in the session's last `mikan.run_cause` entry                           |
| Whether GitHub answers an unmentioned comment    | whether `log.jsonl` exists              | whether the office is in the office registry, which is written before its log is |

## Considered Options

- **Move every host record out of the office directory and give the agent a host-side history tool**: removes more surface, but costs a new tool and loses shell access to the log, while rule 2 already makes the log safe.
- **Mount host records read-only into the sandbox**: works for directories, but needs append-only files, strict mount flags, and careful handling of single-file mounts, and still shows session tool output to other public offices.
- **Check each path before use**: Node has no `openat`, so a check followed by an open races with the agent replacing a directory.
- **For rule 4, keep reading the log but sign each line the host wrote**: keeps one record, but adds a key, a verification step on every read, and still reads a 51 MB log to authorize one update.
- **For Block Kit ownership, read the tool results in the Pi session**: adds no state, but ownership follows the thread a message was posted to, not the session that posted it, and each check would read a whole session.

## Consequences

- A State migration moves existing session files to the State dir.
- The GitHub adapter stops running Git on the host; the agent clones and pushes inside its sandbox with a Vault credential (ADR 0013). ADR 0015 is amended.
- Host-mode execution is operator-trusted and keeps no such boundary.
- `mikan migrate` step `0015-host-owned-office-state` moves each Slack conversation's auto-reply marker into its settings and removes the marker. A marker the agent created before the upgrade is indistinguishable from one `/pi-auto-reply` wrote and is moved too; `--dry-run` lists every conversation it turns on.
- A Block Kit message posted before this change has no host record, so `slack_blockkit` can no longer replace it: its buttons stay until someone deletes the message. Clicks on it still reach the agent.
- A run that was interrupted by the restart that installs this change has no `userId` in its run cause and continues without a platform user, once.
