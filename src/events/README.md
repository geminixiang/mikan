# src/events

## Location and access

Records live under `<state dir>/conversations/<office-key>/events/*.json`. No sandbox layout mounts this directory: agents reach their office's events only through the `event` tool, and only their own office's records exist from the store's point of view. Event text is agent-visible and must never contain secrets. Cross-office scheduling is not a feature of this module: it needs the explicit grants in [the Office policy](../../docs/office-policy.md), which are not implemented.

## Lifecycle

The scheduler loads every registered office's records once at `start()`; afterwards its only inputs are store mutations through `EventScheduleSink` (`scheduleRecord`/`cancelRecord`). There is no filesystem watcher, so a hand-edited file takes effect on the next start. `delete` cancels the timer or cron before the file is removed. A due record becomes a normal conversation event submitted through the target platform's bot, so it shares queueing, credentials, tools, and stop behavior with chat. A one-shot timer is armed in steps of at most `NODE_MAX_TIMEOUT_MS` (2^31 - 1 ms, about 24.8 days), because Node runs a longer `setTimeout` delay after 1 ms.

## Background jobs

`BackgroundJobs` (ADR 0033) is the host side of the `bash_background` tool (`src/harness/tools/bash-background.ts`), which receives it as a `BackgroundJobSink`. The tool registers a job before it starts the wrapper, so a job never runs without a record.

- **Records are host-only.** `<state dir>/conversations/<office-key>/jobs.json` holds each job's owning session, thread, user, and guest directory. A notice is routed from this record alone. The guest writes `<office dir>/.jobs/<id>/{log,pid,exit}`, and the watcher takes one thing from there: the exit code (digits, 0–255, in a file of at most 16 bytes), read through directories opened without following links and a file opened with `O_NOFOLLOW`, because the guest can replace any of them with a link that resolves on the host. It never reads `log`: the notice names the log and carries none of it, so a job's output reaches the model only through `bash`, whose results are redacted. The host deletes nothing under `.jobs`.
- **Delivery.** A notice accepted but not yet run when the process stops is lost, as a queued message is.
- **Limit.** A job that has no exit file after `JOB_LIMIT_MS` becomes terminal first and is then killed through the `JobContainers.exec` port, so the exit file the wrapper writes after the kill cannot produce a second notice.
- **Lifecycle.** `restore()` reads every registered office's records and retains the containers of running jobs; the composition root calls it before the provisioner's first idle check. `start()` begins polling and must follow the bots' `start()`, because an event that opens a Slack office before its continuation scan aborts that office's interrupted runs (ADR 0027).
