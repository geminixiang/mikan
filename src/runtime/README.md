# src/runtime

## Contracts

- A run stays active through response delivery, usage, diagnostics, working-state cleanup, and post-run settlement.
- Platform capability packs arrive as factories, so each runner instantiates its own pack (bind state is per-runner) and core stays platform-neutral.
- Shutdown neither waits for nor aborts a run of a platform that continues interrupted runs (`MessagingInfo.continuesInterruptedRuns`, ADR 0027); the Slack bot continues it after the restart.
