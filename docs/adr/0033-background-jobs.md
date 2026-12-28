---
status: accepted
---

# Background shell jobs

A conversation can start a detached shell command and answer other messages while it runs. The host registers the job before launch and returns its outcome to the originating session.

## Context

Slack's old task threads moved long work into a separate conversation. They saw little use, and a classifier decided whether a reply was a status question, a correction or a new request. Messages now queue in their own session. A slow command still needs a way to finish without blocking that queue. Shell backgrounding alone cannot notify the model and does not survive a container stop.

## Decision

- **Launch.** `start_job` runs a command in a disposable container with the office's authorized workspace. The host registers the destination, not the guest. [Public jobs](../../src/runtime/public-job.ts) run without personal credentials. [DM jobs](../../src/runtime/live-receipts.ts) stay tied to their original owner and session. The DM handle is for `stop_job`, not reading output; accepting a stop request does not confirm exit.
- **Completion.** The [sandbox lease](../../src/sandbox/job-lease.ts) waits for the engine's result. Neither guest-written files nor a PID supplied by the guest prove completion. A missing result is unknown, not permission to run the command again.
- **Delivery.** The completion notice belongs to the session that started the job, not to whoever spoke last. It does not inject raw command output into the model. For follow-up, write a small report to a unique workspace path and read it through the normal tools.
- **Legacy recovery.** The old `bash_background` tool and guest exit-file protocol are retired. [Registered legacy journals](../../src/events/jobs.ts) can supply pending notices only. Recovery reports an unknown outcome and cannot start or signal a process.

## Options considered

| Option                                                            | Why not                                                                                                                                                          |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C0: teach `setsid cmd >log 2>&1 &` in the prompt                  | The model never learns that the job ended, and the idle stop kills it silently.                                                                                  |
| C2: replace Pi's `bash` with one that promotes every slow command | Replaces a foundation's tool and its output rules with about 300 lines of mikan's own.                                                                           |
| C3: a pi-durable task per job that sleeps and checks              | A commit per check, and sleeping tasks resume only while the office storage is open, so a startup scan is needed anyway.                                         |
| A Slack-only delivery path, as task threads had                   | The event seam already existed on every platform; a Slack capability would have needed a second seam and left three platforms without the tool.                  |
| Put the last lines of the log in the notice, as pi-bg-bash does   | The notice is model input, not a tool result, so the tail would skip secret redaction, and the host would have to read a file the guest can replace with a link. |
| Steer the notice into a running turn                              | A steer admitted after the turn answered starts a run mikan does not present. The notice queues instead.                                                         |

## Consequences

- A command can finish while its session is busy. Its notice waits for the session instead of steering work in progress.
- The job container is disposable. A file needed later belongs in the workspace.

## Removal condition

The original 2027-02-22 check was fewer than 20 calls to `bash_background` in the previous 30 days. That tool and its exit-file watcher have been retired. The rule that a notice naming a session runs in that session stays; it is a delivery contract, not part of this feature.
