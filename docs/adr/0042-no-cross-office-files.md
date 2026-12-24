---
status: accepted
---

# Conversations do not read each other's files

2026-12-24. Supersedes the cross-office read access and the visibility switch in [ADR 0008](0008-office-visibility-replaces-door-policy.md). Every run in a Slack conversation received read-only copies of every public channel's working files. That had three costs:

- It disabled personal Git in any DM of an installation with one active public channel ([ADR 0040](0040-snapshot-history.md)), although a DM is where a person's own GitHub identity belongs.
- Each run mounted a new copy path. The engine treats a changed mount as drift, so the computer was replaced on every turn and installed software was lost.
- Text written by anyone in a public channel was placed in front of an agent holding someone else's authority, without that person asking for it.

Production use did not justify this. On the 1.8 installation, a count over all 190 session databases, matching literal paths in tool arguments, found 217 of 138,515 tool calls. 6 of 140 channels and 12 of 47 DMs had ever used it, with 29 calls in the last 30 days. Indirect use through a relative path or a script is not counted.

## Decision

Mount only the conversation's own workspace and the read-only installation-wide memory and skills. People share a file by posting it. Remove the snapshot copier, public-channel verification, the recorded channel kind and the admin switch, which would no longer control anything. Rejected: keeping channel-to-channel copies, because channels used it least and would still lose their computers; keeping the mounts and dropping the Git restriction, because sharing would then reach personal authority without a request; a per-DM choice, because it adds a setting and cannot undo earlier exposure.

A person can still bring untrusted content into a DM by cloning, browsing or attaching. This decision removes the automatic path, not that risk.

## Compatibility

`/shared/public/` and `/workspace/public/` no longer exist. `office.visibility` and `channel-kind` files are ignored; startup lists the unused setting. The office key, `/workspace`, `/shared/MEMORY.md`, `/shared/skills/`, chat and sessions do not change. Files stay with the channel that owns them.

## Migration

Search saved scripts, skills and schedules for `/workspace/public/` and copy what is needed into the conversation that uses it. No files are moved or deleted. A DM with a recorded snapshot exposure, or without proof of a new private workspace, still cannot use personal Git ([ADR 0041](0041-dm-workspace-continuity.md)).

## Rollback

An older build shares public channel files again and restarts the computer replacement. Restore the paired state backup so that an `office.visibility` override dropped by a later settings write takes effect again. Keep personal Git egress off.

## Evidence

`src/test/workspace-isolation.test.ts` checks the mounts for a DM and a channel beside active public channels, and personal Git eligibility for a new DM across a restart. `e2e/computer-continuity.e2e.ts` runs two DM turns in a real container: on `44ef5f37` the second turn had a different container and the installed file was gone; now both survive. Slack and GitHub are simulated.

## Removal condition

None: this removes a feature. Automatic sharing should return only with a new decision that keeps the computer stable and personal authority separate.
