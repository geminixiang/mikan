---
status: accepted
---

# Let the agent request a connector login without handling the link

GitHub could offer a private sign-in button, but a person asking for Google Cloud access had to know a slash command and service ID. Use the same enrollment path for personal OAuth services rather than adding a separate login tool and callback per provider.

## Decision

In a verified live Slack DM, the agent selects a service. The host checks the configured OAuth provider, owns the short-lived link, verifies the recipient and posts to the original thread. Neither the model nor the sandbox chooses a URL or recipient. Scope outstanding offers and duplicate suppression by service as well as owner. A browser visit does not activate an account.

Use the existing signed pending confirmation, verified owner action and message receipt. Keep the private fallback for delivery problems. Do not infer account identity from a display label. Only GitHub retains [conditional continuation](0044-github-login-continuation.md). A second service or unrelated tool use must not replay work. In particular a Cloud login does not approve [installation](0052-approved-private-install.md) or sign in the sandbox CLI.

### 2026-12-30 · Project setup after GitHub confirmation

The first GitHub child used to omit all login and install actions to prevent another GitHub prompt. A real private clone succeeded but the child tried a shell install against Artifact Registry, received a 401 and left a partial virtual environment. The journal already binds that child to the original owner-authored, attachment-free Slack request. Reuse its verified destination and original occurrence for Google Cloud sign-in and the separate installation review. Do not enable a new GitHub prompt, metadata reads, other services or any new action on jobs and interrupted recovery. After Cloud confirmation, ask for a fresh owner reply rather than replaying the clone. Existing environments still require the owner's decision.

## Compatibility

Keep explicit login commands, legacy GitHub interactions and existing provider policies. This does not enroll team accounts or collect API keys. Channels, scheduled jobs and viewers cannot request a personal sign-in button.

## Migration

No new credential store or Slack command. Use the existing personal-account setup and local OAuth clients. [Account binding](0057-owner-mcp-account-binding.md) still applies.

## Rollback

Drain pending sign-ins before reverting. If a new button is no longer recognized after rollback, request a new link in the original DM. Do not repeat an unconfirmed action.

## Evidence

The [Slack owner action tests](../../src/test/slack-owner-button.test.ts) cover interactive routing. The [vault tests](../../src/test/vault-personal-kernel.test.ts) exercise enrollment and account activation. The [continuation tests](../../src/test/queued-message-provider-context.test.ts) distinguish linked and unlinked project setup from jobs and recovery. These fixtures are not live provider consent.

## Removal condition

Review on 2027-06-30. If 0 installations use agent-initiated login outside GitHub, reconsider the additional entry point while retaining explicit DM commands.
