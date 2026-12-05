# office

## Contracts

- Storage paths use the versioned `OfficeKey` (`v1-<platform>-<readable>-<16 hex>`), whose digest is SHA-256 over both values (ADR 0005) — the readable middle is a hint, the digest is the authority. `officeStateDir(stateDir, address)` is the one path helper exported for stateDir-only surfaces that hold no Office value, such as migration and settings helpers.
- The registry instance and recorded-office cache live on the Workspace value — there is no process-wide registry state.

## Callers

A chat log record whose `threadTs` is its own `ts` is read as top-level: Slack's history marks a thread parent that way, and backfills before 1.7.1 wrote it unchanged.

The `Office` value is the argument, not a bag of derived strings: option objects that used to carry a workspace root plus a conversation id plus a state dir now carry one `office` field, and callers read `office.dir`, `office.key`, `office.stateDir` from it.
