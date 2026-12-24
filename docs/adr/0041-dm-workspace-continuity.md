---
status: accepted
---

# Missing history is not a private Slack workspace

_Superseded by [ADR 0043](0043-login-gives-git-in-dm.md)._

2026-12-24. [ADR 0040](0040-snapshot-history.md) remembers exposure once a snapshot is offered. Its absence cannot establish that an older DM was never exposed. Reconnecting the same user does not establish file provenance either.

## Decision

In the single-writer installation, record the device, inode and birth time of a newly created Slack DM workspace in its existing host installation binding. Do so only when the workspace, per-office state and registry entry are all absent. Use exclusive directory creation and the existing no-replace binding write. A failed creation may leave a directory but must not grant permission on retry. The broker selection and subsequent host checks require matching directory identity and no recorded public snapshot. The existing identity, membership and connection checks still apply. Do not infer authorization from an empty directory, a guest marker, or a user reconnect.

## Compatibility

This is a conservative local continuity check, not a portable ID or content attestation. A restored copy, a remounted device or an older binding can lose sandbox Git eligibility. The office key, file paths, chat and session ownership do not change. Filesystem identity does not detect in-place edits, a restored stale host record on the same directory, or arbitrary untrusted input. No new service or knob.

## Migration

Existing installations must not fabricate a binding or remove old files to unlock Git. Preserve all work. Keep personal Git egress off until the deployment has an approved and tested transition. This guard is containment, not the final migration experience.

## Rollback

Earlier readers do not enforce this field. Disable personal Git egress before reverting; restore a verified matched state and workspace pair. A directory restored onto a new inode is not automatically trusted.

## Evidence

On `14ab6adf`, a legacy binding, lost binding, pre-existing workspace, pre-existing state and a replaced directory each passed both the owner lookup and host recheck in a local fixture. `src/test/snapshot-git-history.test.ts` now expects no lookup and denial for those cases, plus success for repeat admission of an unchanged fresh DM. No live credentials are involved.

## Removal condition

None: replace only with equivalent evidence covering re-registration, restore and live checks. Do not remove to make a migration pass.
