---
status: accepted
---

# Run conversations on pi-durable

Pi 1.0 removed the experimental harness from `@earendil-works/pi-agent-core`: `AgentHarness`, lanes, session repositories, compaction, execution environments, and the coding tools. The package keeps only `Agent` and its loop. Durable sessions moved to the new `@earendil-works/pi-durable`, which is a different design, not the old API under a new name. mikan relied on Pi to persist each turn, compact, retry, and recover an interrupted run, so staying on Pi means choosing where those guarantees now come from.

## Decision

1. **Conversations run on the pi-durable `Harness`.** Pi keeps owning persistence, the generation and tool loop, retry, compaction, and recovery. mikan does not rebuild them on the core `Agent`.
2. **Storage is shared by the office.** [ADR 0018](0018-one-durable-storage-per-office.md) replaces the original per-session storage with one SQLite storage per office.
3. **mikan tools become durable tool registrations.** Each tool is adapted at one seam to `execute(args, api, context)`; the authorized executor, office, and run context are bound per run in closures, as before. The sandbox coding tools come from `@earendil-works/pi-durable/tools`, running on mikan's sandbox execution environment.
4. **Tools are `replay: "unsafe"` unless proven otherwise.** After a crash, an interrupted call returns an `interrupted` error to the model instead of running again; side effects are never repeated.
5. **Recovery follows [ADR 0027](0027-interrupted-runs-continue-after-restart.md).** Bind interrupted work before resuming the Harness.

## Considered Options

- **Core `Agent` plus a mikan session journal**: keeps the smallest dependency, but moves persistence, compaction, and crash recovery into mikan, which then maintains a second durable framework next to Pi's.
- **Pin Pi 0.99**: no migration, but every later Pi fix and provider update is lost, and the removed harness gets no maintenance.
- **pi-coding-agent SDK**: brings a CLI-oriented session format and policy that mikan does not want.

## Consequences

- pi-durable is marked experimental; its API may change between releases, so the dependency is pinned and upgraded deliberately.
- Tool progress, retries, and compactions reach mikan's presenter through pi-durable's agent events instead of harness events.
