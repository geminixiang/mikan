---
status: accepted
---

# ADR 0049: Reserve `google_cloud` for Scoped Access

Date: 2026-12-27

## Decision

Reserve exact OC service ID `google_cloud` for dedicated scoped access ([approved downloads](0059-native-package-reads.md) and [repository metadata](0056-personal-repository-reads.md), not general MCP). Exclude preexisting and DM-confirmed `google_cloud` accounts from owner MCP grants. Block `google_cloud.*` actions in owner execution tokens with no proxy grants, preventing blanket consent for future writes. Does not revoke external tokens or claim admin isolation.

[Personal Google Cloud MCP](0062-personal-cloud-mcp.md) uses a separate ID, OAuth client and confirmation. It does not relax this exclusion.

## Compatibility

Other service IDs, OAuth clients, localhost services, and settings are unchanged. An active login or outstanding account confirmation still pauses owner MCP, including for Cloud. [Ended login attempts](0057-owner-mcp-account-binding.md) do not activate Cloud or indefinitely block other services. An expired, previously confirmed Cloud account does not block Sentry.

## Migration

Operators using custom `google_cloud` providers must review before upgrade. Use `forget` to close older handles.

## Rollback

Before reverting, disconnect or disable the Cloud provider. Earlier versions can expose Cloud accounts through owner MCP.

## Evidence

Synthetic tests: preexisting `google_cloud` alone no longer receives owner MCP; mixed confirmed Sentry remains unaffected by stale Cloud state; fabricated writes are rejected without dispatch.

## Removal condition

Review on 2027-12-31. Remove only if the identifier is retired with 0 remaining bindings, or a replacement policy independently prevents unintended action access.
