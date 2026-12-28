# src/vault

## Local use

- `personal-vault.ts`: `createPersonalVault` binds callers before startup and owns the journal files, signing key and polling lifetime. It mounts `personal-kernel.ts` only when OpenConnector and an enrollment URL are configured. Without them, chat and local work still run.
- `signing-key.ts`: `openInstallationSigningKey`, the installation's 32-byte signing key, created once in that root.
- `enrollment-pages.ts`, `enrollment-notices.ts`, `connection-intents.ts`, `connector-binding*`: single-use pages, DM notices, enrollment intents and broker.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/personal-vault.test.ts src/test/vault-personal-kernel.test.ts src/test/vault-enrollment-page.test.ts src/test/vault-signing-key.test.ts`.
