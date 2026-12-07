# src/migrations

Every conversion of persisted files from an older format lives here ([ADR 0014](../../docs/adr/0014-versioned-state-migrations.md), [ADR 0019](../../docs/adr/0019-migrations-start-from-0-5-3-only.md)). Other modules read and write only the current format.

## Contracts

- Append new steps; once 1.0.0 is released, never renumber, reorder, or edit a released step, because `~/.mikan/migrations.json` records applied steps by ID. Unknown IDs in that record are ignored, so a removed step does not reappear as pending. At release, run `CHECK_MIGRATION_RELEASE_BOUNDARY=1 npm test -- src/test/released-migrations.test.ts` and append only the new ID/digest pairs from the diff to `src/test/released-migrations.json`. If an existing pair differs, append a repair step instead.
- The only supported upgrade is from 0.5.3 to 1.0.0. A step whose only users are 1.0.0 prerelease installs is not added, and before 1.0.0 is released such a step is removed.
- `mikan migrate` (`src/cli/migrate.ts`) is the only runner. With steps pending, it refuses to start unless `~/.mikan/settings.json` and the workspace exist, because a missing `~/.mikan` or `--workspace` otherwise finds nothing to convert, records every step as applied, and leaves a rerun with the right paths nothing to do.
- Resolve anything ambiguous before writing, and throw with the path and the fix, for example `--owner <conversationId>=<platform>` or "merge A into B".
- `mikan migrate --sandbox <spec>` is accepted and ignored, so commands copied from older instructions keep working; no step reads it. Vaults that a `host` or `container:<name>` daemon wrote are left in place under `~/.mikan/vaults` and are no longer read.
- Before applying office log repair, stop the daemon, **all office sandboxes**, and any other workspace writers. The CLI checks running managed container names on the selected engine before replacement but cannot detect other engines, host processes or remote mounts. If the engine is unavailable, restore it before applying. Run as the office directory owner; correct mismatched ownership offline rather than migrating as root. Allow space for each original in its office State dir and one sibling temporary log. To roll back, stop all writers first and restore the original bytes with the original log owner and mode.
- To measure an offline copy without running other pending migrations: `npm run build`, then `node scripts/preview-office-logs.mjs <copied-state-dir> <copied-workspace>`. Include the matching office registry in the state copy. This preview neither writes nor contacts an engine.
- A step that talks to Docker uses the injected `DockerCli`. It runs the engine `CONTAINER_ENGINE` names; a missing executable means there are no containers to handle.
