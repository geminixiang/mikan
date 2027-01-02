---
status: accepted
---

# Runs interrupted by a restart continue in pi-durable

When mikan restarts while an agent run is going, pi-durable continues that run where it stopped, as Pi's own hosts do. mikan no longer aborts the interrupted work of a platform that continues it: it binds each interrupted session and then calls `harness.resume()`. This replaces aborting the run and submitting a new resume prompt.

## Context

Long runs can span hours, making a deploy or crash during one likely.

pi-durable already keeps such work (`@earendil-works/pi-durable` 1.2 README, "Persist and Resume"; the upstream specification on `close()`): work interrupted by a crash or by `close()` stays pending, `close()` writes no task outcome, and `harness.resume()` continues it. A tool call cut off mid-run reruns only when the tool is `replay: "safe"`; otherwise the model gets "Tool X was interrupted and may have partially run". A crash and a close are treated alike, and nothing limits how often work resumes. Pi's coding agent calls `harness.resume()` when it opens a session.

mikan originally aborted unfinished runs before the next prompt, without a recorded reason. One storage per office then made it necessary: the first submission to any conversation starts the scheduler for all of them, and a pending generation of a conversation mikan has not bound fails without an answer or an error. The old Slack task implementation kept the abort for tasks and restarted them as a new run with a resume prompt, after a prototype in which native continuation without a prompt gave up. Shutdown waited up to 5 minutes for foreground runs and then aborted them. No production restart from 2026-10-01 to 10-13 interrupted a run, because deploys waited for an idle daemon; that stops holding once runs last hours.

### Measurements

pi-durable 1.2, real model, a shell tool that streams its output, the run asking for `sleep 20; date +%s`, the process stopped 2 s into the command and reopened; 5 trials per cell:

| Stop      | Continuation on reopen                        | Answered        | Tokens after reopen |
| --------- | --------------------------------------------- | --------------- | ------------------- |
| `SIGKILL` | Native, nothing added                         | 0/5             | 475                 |
| `SIGKILL` | Native, one standing line in the instructions | 5/5             | 1,063               |
| `SIGKILL` | Native, a steer message                       | 5/5             | 1,071               |
| `SIGKILL` | Abort, new run with the resume prompt         | 5/5             | 1,066               |
| `close()` | The same four                                 | 0, 5, 5, 5 of 5 | as above            |

The earlier finding that native continuation costs more tokens did not hold, and a standing instruction replaces the per-resume prompt; with a steer the model sometimes reran only part of the command.

A prototype inside mikan on a local Slack workspace, killing the daemon during `sleep 90; date +%s`: a channel thread continued and answered; a thread interrupted twice continued after each restart; two threads interrupted in one office both continued once both were bound; `SIGTERM` exited in about 1 s instead of waiting for the run, and the run continued after the restart. Startup took 0.1–0.6 s more for 11 channels. A top-level DM was not measured, because the model then delegated such requests to a task thread.

## Decision

1. **The system prompt says what an interrupted tool means**: check what it already did, rerun it if that is safe, and finish.
2. **A platform declares that it continues interrupted runs** (`MessagingInfo.continuesInterruptedRuns`). Slack opts in. Detaching on shutdown leaves work available to resume.
3. **Bind before resuming.** [Session storage](../../src/sessions/session-store.ts) separates inspection from recovery and coordinates continuation across the office. A pending task must still match its conversation and session instance. An unpinned session still unbound after 60 seconds is aborted so the others can continue. For pinned work, [ADR 0063](0063-recovery-and-delivery.md) pauses the office instead: resolve the failed binding and restart to retry recovery.
4. **Check the original submission.** The outcome of a later turn or an idle session is not evidence that this request finished. See [the continuation tests](../../src/test/run-continuation.test.ts).

## Considered Options

- **Native continuation (chosen):** pi-durable owns the work's lifetime, as in Pi; mikan only binds and orders.
- **Abort and start a new run with a resume prompt, for every session:** worked in a prototype and costs the same, but keeps mikan's own copy of resume, its prompt, and its own limit.
- **Only the abort-on-open removal, binding as messages arrive:** a message to one session would start the scheduler before the others are bound, and they fail silently.

## Consequences

- A deploy no longer waits for Slack runs, and a Slack run continues after it.
- An interrupted unsafe tool is not replayed by Pi. A write whose outcome is unknown must not be repeated.
- A run whose step crashes the daemon crashes it again after each restart, as in Pi; the process manager's restart backoff bounds it.
- This decision covers admitted work, not arbitrary messages sent during downtime. [Slack input receipts](0036-slack-input-receipts.md) handle redelivery.
- The interrupted transcript scan covers office storages written in the last 24 hours. Reading a session for inspection does not abort its pending run.
