---
status: accepted
---

# Preserve the Git restriction when Slack DM snapshot files disappear

_Superseded: snapshots are no longer created ([ADR 0042](0042-no-cross-office-files.md)) and old records no longer restrict Git ([ADR 0043](0043-login-gives-git-in-dm.md))._

2026-12-24. A DM's files persist beyond any one run. Checking just the current mount list fails when a public source becomes private after a previous turn. Deleting the source snapshot does not undo local copies. Do not scan user files for provenance or reset the workspace.

## Decision

For Slack direct offices, atomically set `publicSnapshotSeen: true` in the host installation binding before handing off a capture with public files. It records a possible exposure, not a claim that a particular file was opened. Never clear it on visibility changes, restart, login or a guest request. Recheck the host restriction when verifying an existing computer admission. Ordinary eligibility checks still apply. A failed lookup with no published snapshot restricts that run, not every future run.

## Compatibility

This restricts personal Git eligibility; it does not change the guest layout or revoke an already submitted action. A private channel is not a DM. The record is not an audit of other data ingress. There is no automatic reset and no user-configurable bypass.

## Migration

Older bindings cannot prove that no public data was ever exposed. Before enabling Git on an upgraded installation, keep egress disabled until a trusted cutover path for existing work is established. Do not delete bindings to regain Git access. No historical files are scanned or modified.

## Rollback

Older code ignores this field. Keep Git egress off during rollback and preserve the paired state and workspace. Never treat restoring a pre-exposure registry alone as restoring a private workspace.

## Evidence

Until ADR 0042, `src/test/snapshot-git-continuity.test.ts` reproduced the change with local Slack receipts, an actual snapshot and journal, and a synthetic owner lookup. It proves neither credential disclosure nor complete prevention of untrusted inputs. The release gate remains open in `docs/2.0.md`.

## Removal condition

None: do not retire this restriction until the replacement prevents authorization from being regained through a visibility change, including for existing installations.
