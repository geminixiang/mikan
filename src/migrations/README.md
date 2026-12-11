# src/migrations

Block: **Edge**. Ownership, contracts, and allowed consumers are in [docs/architecture.md](../../docs/architecture.md); this file covers local use only.

## Local use

- `index.ts` holds `MIGRATIONS`, the ordered steps, and `runMigrations`; `mikan migrate` (`src/cli/migrate.ts`) runs them, and the daemon refuses to start while one is pending.
- Do not edit a released migration; append a repair step instead. `src/test/released-migrations.test.ts` fingerprints released steps against `src/test/released-migrations.json`. At release, run `CHECK_MIGRATION_RELEASE_BOUNDARY=1 npm test -- src/test/released-migrations.test.ts` and append only the new ID and digest pairs it reports.
- 2.0.0 adds no migration step; its upgrade is the manual step in the CHANGELOG's 2.0.0 Upgrade section.
- A step that talks to the container engine takes the injected `DockerCli` from its `MigrationContext`.
- `node scripts/preview-office-logs.mjs <state-dir-copy> <workspace-copy>` (after `npm run build`) previews the office-log repair on a copy without writing.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/migrations.test.ts src/test/released-migrations.test.ts`.
