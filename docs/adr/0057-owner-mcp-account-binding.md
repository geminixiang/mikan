---
status: accepted
---

# Bind personal MCP grants to the confirmed provider account

A connection ID can survive a change of account. A check in Mikan before a request cannot constrain which credential OpenConnector (OC) later selects, and dropping the reply cannot undo a write. This extends [personal Workspace and Sentry access](0047-personal-workspace-and-sentry.md).

## Decision

When minting the owner's scoped MCP grant, bind each managed Workspace and Sentry connection ID to the provider account ID in its confirmed record. Require the field on both advertised mint and summary schemas before requesting a pinned grant. Require an exact admin mint response before using the grant. OC enforces these immutable restrictions on the credential selected for refresh and the credential handed to the executor. Never retry without the bindings. A caller-supplied header would let a caller omit the check and duplicate OC's choice of alias or default connection.

Mikan still verifies the owner and the reply. A grant covering multiple services is retired as a unit if it cannot be verified. Do not repeat an action with an uncertain outcome. The provider-reported account ID can be an email address; this is not a separate OIDC attestation.

## Compatibility

Older issuers cannot safely run these personal tools. A confirmed incompatibility can leave an ordinary DM usable without owner MCP; uncertain grant cleanup is not an incompatibility. Explicit sibling connections still need their own grants. A token with an account binding cannot fall back to virtual unauthenticated connections. Team tools, the Git relay and Cloud routes keep their existing grants.

## Migration

Back up the paired installations. Upgrade all OC workers and apply migration 0029 before enabling bindings. Follow the [account checks](../../src/content/docs/sandbox/vault.md#workspace-and-sentry-account-checks). Reconfirm accounts that lack verified identity evidence. No Mikan account database conversion is required.

## Rollback

Disable affected personal access, drain work and reconcile outstanding tokens before reverting OC. Restore compatible application and database versions together. Do not leave pinned grants active on an older worker.

## Evidence

The [owner integration test](../../e2e/owner-accounts.e2e.ts) uses an in-process OC, real SQLite and inert executors. Changing the account under the same ID after Mikan's check prevents executor entry without blocking another owner. This is not a live provider test.

## Removal condition

Review on 2027-06-30. Retire the fork-specific contract when upstream OC enforces equivalent account selection for both services with 0 executor calls after a same-ID account change and 0 outstanding grants after revocation. Keep the identity requirement.
