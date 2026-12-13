# src/vault

Block: **Vault**. Ownership, contracts, and allowed consumers are in [docs/architecture.md](../../docs/architecture.md); this file covers local use only.

## Local use

- `personal-kernel.ts`: main mounts `mountPersonalVault` only when OpenConnector and an enrollment URL are configured. Without them, chat and local work still run.
- C5: at selection, copy `boundAction.grantGeneration` directly to the host-only effect receipt, before dispatch. It is an opaque string, deliberately omitted by object spread and JSON serialization of the action. `readEffectGeneration(effect)` must synchronously read the **previously persisted** value for that exact Run-issued effect. Never populate it from the `claimEffect` version argument, from current selection, or from tool input. Vault checks it before allowing a claim; main leaves both Run operations disabled until C5 is wired.
- `signing-key.ts`: `openInstallationSigningKey`, the installation's 32-byte signing key, created once in that root.
- `personal-catalog.ts`, `enrollment-pages.ts`, `enrollment-notices.ts`, `connection-intents.ts`, `connector-binding*`: the kernel's catalog, single-use pages, DM notices, enrollment intents and broker.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/vault-personal-kernel.test.ts src/test/vault-enrollment-page.test.ts src/test/vault-signing-key.test.ts`.
