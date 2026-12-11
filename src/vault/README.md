# src/vault

Block: **Vault**. Ownership, contracts, and allowed consumers are in [docs/architecture.md](../../docs/architecture.md); this file covers local use only.

## Local use

- `credentials.ts`: `CREDENTIAL_FAMILIES`, the one table of credential families; `writePersonalCredentials` and `forgetPersonalCredentials` (called from `/login`); `ownsLogin`, whether a login marker names this person; `selectRunCredentials`, a run's verified env and files for its sender.
- `types.ts`: `VaultManager`, the store interface; `index.ts`: `FileVaultManager`, its implementation under the state directory.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/credentials.test.ts src/test/vault.test.ts`.
