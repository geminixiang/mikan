# src/vault

Block: **Vault**. Ownership, contracts, and allowed consumers are in [docs/architecture.md](../../docs/architecture.md); this file covers local use only.

## Local use

- `types.ts`: `VaultManager`, the store interface; `index.ts`: `FileVaultManager`, its implementation under the state directory.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/vault.test.ts src/test/vault-policy.test.ts`.
