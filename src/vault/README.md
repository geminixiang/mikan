# src/vault

Block: **Vault**. Ownership, contracts, and allowed consumers are in [docs/architecture.md](../../docs/architecture.md); this file covers local use only.

## Local use

- `personal-kernel.ts`: `mountPersonalVault`, the personal enrollment, grant store and OpenConnector selection; main mounts it once with a private 0700 root.
- `signing-key.ts`: `openInstallationSigningKey`, the installation's 32-byte signing key, created once in that root.
- `personal-catalog.ts`, `enrollment-pages.ts`, `enrollment-notices.ts`, `connection-intents.ts`, `connector-binding*`: the kernel's catalog, single-use pages, DM notices, enrollment intents and broker.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/vault-personal-kernel.test.ts src/test/vault-enrollment-page.test.ts src/test/vault-signing-key.test.ts`.
