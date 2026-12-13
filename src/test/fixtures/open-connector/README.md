# OpenConnector fixtures

`dispatch.ts` models an issuer with two credentialed accounts. The tests use the bearer received at the mock issuer to check which account an action reaches. `open-connector-cutover.test.ts` exercises the manual 1.8 migration boundary without a deployment or container engine.

Run `npm test -- src/test/vault-personal-kernel.test.ts src/test/harness-mcp-codemode.test.ts src/test/open-connector-cutover.test.ts` for the local owner-client and migration paths. `vault-official-issuer.test.ts` separately exercises a disposable v1.11 issuer when its local binary is supplied. Never point fixtures at a deployment.
