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
2. **The host never follows links in agent-owned paths.** When it reads or writes a file directly inside the office directory, such as `MEMORY.md`, it opens that file without following a final symbolic link and requires a regular file. It writes new files below the office directory only after confirming that no directory on the path is a link.
3. **Records the host rewrites live in the State dir.** Session files and chat logs live outside the mounted workspace and are not projected into sandboxes. Paths stored inside them are never opened.
4. **No host authorization comes from an agent-owned path** (added 2026-12-05). Whether mikan answers, whom a run acts as, and which messages a tool may change are decided from the State dir or the Pi session, never from a file in the office directory.

The [2.x compatibility examples](0039-stable-2x-contract.md) keep `log.jsonl` and `sessions.db` on the host. A guest file of the same name grants nothing. The host tracks Block Kit ownership, auto-reply settings, work identity and office registration separately. The model can read conversation history through `history`.

## Considered Options

- **Mount host records read-only into the sandbox**: works for directories, but needs append-only files, strict mount flags, and careful handling of single-file mounts.
- **Check each path before use**: Node has no `openat`, so a check followed by an open races with the agent replacing a directory.
- **For rule 4, keep reading the log but sign each line the host wrote**: keeps one record, but adds a key, a verification step on every read, and still reads a 51 MB log to authorize one update.
- **For Block Kit ownership, read the tool results in the Pi session**: adds no state, but ownership follows the thread a message was posted to, not the session that posted it, and each check would read a whole session.

## Consequences

- For existing deployments, follow the [host history cutover](../../src/content/docs/upgrade-2.0.0.md#host-history-cutover). A pre-existing workspace log is not host evidence.
- Git runs inside the sandbox. For a linked DM the host adds GitHub authorization to requests, not to the guest environment ([ADR 0043](0043-login-gives-git-in-dm.md)).
