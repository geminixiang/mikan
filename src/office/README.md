# src/office

Block: **Office**. Ownership, contracts, and allowed consumers are in [docs/architecture.md](../../docs/architecture.md); this file covers local use only.

## Local use

- `index.ts`: `createOfficeAddress` and `officeKey` for a conversation, `createWorkspace` for the deployment, then `workspace.office(address)` for an `Office` value whose `dir`, `stateDir`, `key`, and `logPath` callers read instead of building paths.
- `log.ts` appends to and reads the office's conversation log (`appendOfficeLog`, `appendBotResponseLog`, `readOfficeLog`).
- `projection.ts`: `resolveWorkspaceProjection(office)` gives the mounts a run's sandbox gets.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/office-address.test.ts src/test/office-layout.test.ts src/test/office-log.test.ts src/test/office-registry.test.ts src/test/office-visibility.test.ts`.
