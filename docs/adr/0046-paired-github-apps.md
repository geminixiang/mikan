---
status: accepted
---

# Use two GitHub Apps on one OpenConnector for team and personal access

2026-12-26. Deployment decision extending [ADR 0043](0043-login-gives-git-in-dm.md), [ADR 0044](0044-github-login-continuation.md) and [ADR 0045](0045-team-github-app.md). This is not approval for a production cutover.

## Decision

Use one OpenConnector (OC) per deployment. Register two distinct GitHub Apps when both capabilities are required:

- **Personal**: configure the GitHub OAuth client in OC with this App's client ID, client secret and OC callback. The person authorizes the App and confirms the provider identity in the originating DM. Each user's connection is scoped independently. Request only required permissions for selected repositories. The host uses the resulting user access token through OC; no installation key is needed for this flow. GitHub, not a rewritten body or commit trailer, records the App attribution.
- **Team**: install a separate read-only App on selected repositories. Store the App identifier, installation identifier and signing key only in OC. Use the team scope and explicit Slack channel bindings from ADR 0045. Never fall back to a user's authority or to the personal App's installation.

This is not two global OAuth client configurations. The team installation is a `custom_credential` connection, not a second OAuth default. Separate registrations make the team App read-only at GitHub even if a host policy fails. OC v1.13.0 requests the installation's full permissions. A single write-capable App with an underprivileged channel policy would not give this protection.

## Compatibility

The decision selects a deployment configuration. It does not force an OAuth App migration, change the webhook adapter or require both Apps to start Mikan. The user App can reach fewer repositories than the previous OAuth App. Empty classic scopes are not proof of missing or unlimited GitHub App permissions. The native App attribution is not a promise that each GitHub page displays it. The unreleased OC extension is still required for the current DM Git transport, not for the two authentication methods.

## Migration

Use a test repository first. Verify GitHub installation selection and permissions in the provider UI, the callback origin, the two OC scopes and exact channel allowlist. Keep old client credentials available for existing connections until their refresh and retirement plans are known. Obtain new user consent. Test one allowed read per path, each path's refusal of the other connection, and access outside the installation before rollout. Do not copy individual bearer tokens into settings, containers or chat.

## Rollback

Drain active requests, remove team bindings, reconcile temporary grants and disconnect only the new connections. Restore the previous OAuth client and reauthorize if necessary. Removing a local connection does not retract chat history or necessarily revoke the entire provider grant. Do not restore obsolete shared credentials.

## Evidence

[Live QA results](https://github.com/geminixiang/mikan/blob/0a85d2f7871aba57e837fb2c081240fb74ab60dd/docs/testing/github-app-user.md) distinguish the isolated write test from the single-OC, two-App Slack test. `src/test/team-github.test.ts` and `src/test/vault-personal-kernel.test.ts` exercise the separate authorization boundaries. Production remains on hold.

## Removal condition

On 2027-03-31, if zero deployments need both capabilities after 30 days of use, review whether to retire the paired setup guide. Do not merge the permission boundaries without equivalent provider-enforced protection.
