# src/office

## Local use

- `index.ts`: `createOfficeAddress` and `officeKey` for a conversation, `createWorkspace` for the deployment, then `workspace.office(address)` for an `Office` value whose `dir`, `stateDir`, `key`, and `logPath` callers read instead of building paths.
- `log.ts` appends to and reads the office's conversation log (`appendOfficeLog`, `appendBotResponseLog`, `readOfficeLog`).
- `projection.ts`: only Sandbox materializes mount plans, using an admitted work projection.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/office-address.test.ts src/test/office-layout.test.ts src/test/office-log.test.ts src/test/office-registry.test.ts src/test/workspace-isolation.test.ts`.
