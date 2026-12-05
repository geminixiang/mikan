# src/runtime

## Contracts

- A run stays active through response delivery, usage, diagnostics, working-state cleanup, and post-run settlement. `session-lifecycle.ts` owns the settlement record and the runner lease, and deferred invalidation and eviction run only after both are released.
- `/new` resets only its own session, after that session's active run settles; runs in other sessions of the office neither delay it nor wait for it. Platform capability packs arrive as factories, so each runner instantiates its own pack (bind state is per-runner) and core stays platform-neutral.
- A cached runner is the sole writable durable session handle for its file: lifecycle reuse checks the expected file before scope resolution can open the same path, and active leases prevent invalidation or eviction until their work settles. Shutdown neither waits for nor aborts a run of a platform that continues interrupted runs (`MessagingInfo.continuesInterruptedRuns`, ADR 0027); the Slack bot continues it after the restart.
