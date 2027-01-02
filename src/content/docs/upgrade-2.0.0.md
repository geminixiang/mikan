---
title: Upgrade to 2.0
slug: upgrade-2.0.0
description: Prepare 1.8.x state, retire old sandboxes and shared credentials, and re-link personal accounts.
---

Rehearse on a separate, matched copy of state and workspace. This guide does not authorize production cutover or a stable release. [2.0 release gates](https://github.com/geminixiang/mikan/blob/main/docs/2.0.md)

Using Workspace or Sentry? [Upgrade all OpenConnector workers first](/sandbox/vault/#workspace-and-sentry-account-checks) and verify account enforcement before enabling personal access.

Schedule downtime. This is a manual cutover, not a rolling upgrade. Do not install or start 2.0 until the steps below say to do so.

## Upgrading an earlier 2.0 beta: interrupted work and notices

Stop writers and take a matched backup of state, workspace, configuration and OpenConnector before upgrading. On the first start, mikan holds back older setup-failure notices whose delivery cannot be verified. If you see `Setup notice unconfirmed`, check the original conversation and the work outcome. A missing notice does not mean the request never ran. Do not delete the attempt or resend the request just to test it.

If a Slack office is paused because interrupted work could not resume, resolve the binding error and restart mikan within the 24-hour recovery window. Do not open the upgraded journal with an older binary: it may resend a notice. To roll back, first reconcile external effects and restore the matching pre-upgrade backup with its binaries.

## Review office events

[Office events](/events/) now share the originating session’s history. Files without `thread` still target the top level. For Slack Metabase reports, run `mikan office schedules` with the new binary and [review each destination and definition](https://github.com/geminixiang/mikan/blob/main/docs/testing/team-metabase.md#allow-a-recurring-schedule) before approving its v2 hash. Even top-level schedules with old hashes run without Metabase access.

Before downgrading, disable thread and topic timers and drain pending work. Older builds ignore `thread` and can send the result to the entire channel. Restore the matching backup and check for old schedules and approvals before restarting.

## If you used the unreleased computer-linking preview

Only preview deployments with active links need to unlink. Back up the state and workspace together, drain outstanding work, then use `!computer unlink` in the initiating DM **on the previous preview build**. Verify both endpoints are unlinked and preserve any files you need from the shared environment before upgrading. Remove the retired `personalComputers` setting. A journal with active links refuses startup. Unlinked preview data is not deleted or automatically merged into conversation offices. Old linked work is not replayed there. `/login` for external services is unaffected.

## 0. Finish state migrations on 1.8.x

Confirm you are running 1.8.x. If you are on an older version, get to 1.8.x first. Version 2.0 has no legacy migration runner and refuses to start if the required migration records are missing.

Record the exact state directory and workspace that the **2.0 service** will use. Then pause intake and drain work as described in [step 1](#1-drain-work), stop the old daemon and its sandboxes, and back up state and workspace. Run the following **with the 1.8.x binary and as the future daemon user**. The user determines the state directory (`~/.mikan`); substitute the exact workspace path:

```bash
mikan migrate --workspace /srv/acme/mikan/workspace
mikan migrate --workspace /srv/acme/mikan/workspace --dry-run
```

Both commands must succeed, and the dry run must report `No pending migrations.` If the migration stops partway through, preserve the failed copy separately and restore the paired pre-migration backup. Reconcile external effects before any retry; restoring files does not undo those effects. In released step `0015-host-owned-office-state`, if both `auto-reply.jev` and `auto-reply` exist, an interruption after removal of `auto-reply.jev` can make a retry silently change the saved Slack auto-reply mode from `jev` to `on`.

Check both paths again before starting 2.0. Fresh 2.0 onboarding writes the same installation ID to state and workspace. A migrated 1.8 state has no installation ID, so it must use an existing, unmarked workspace. A missing workspace, a 2.0 workspace paired with 1.8 state, a directory holding none of the conversation directories registered in the state, or a replaced workspace directory stops startup. Two legacy directories that each hold one of those conversation directories cannot be distinguished by this check. Verify the original paths and files before starting. Do not delete a baseline marker or create an empty directory to bypass a refusal.

Remove group and other write permission from the state directory, the workspace root, and every parent of either path that the daemon user owns. Substitute the actual paths; repeat the second command for each such parent. Do not run this recursively. Startup errors name the offending path. A writable ancestor without the sticky bit, including a root-owned ancestor, can also block startup; use a trusted path rather than changing unrelated system directories.

```bash
chmod go-w -- "$HOME/.mikan" /srv/acme/mikan/workspace
chmod go-w -- /srv/acme/mikan
```

**Do not run `mikan migrate` on 2.0.** Current builds reject the retired command. Earlier 2.0 betas may start a daemon in `./migrate` instead. If that is the intended workspace, use the explicit path `mikan ./migrate`.

## 1. Drain work

Before stopping 1.8, pause new submissions and scheduled starts. Let active runs and background jobs finish, or cancel them and confirm that they exited. Record schedules you want to recreate. Do not restart with unresolved old jobs or old queues you cannot verify.

Let in-flight Slack work finish before shutting down 1.8. Version 2.0 does not use 1.8 Slack receipts as a resume point. History backfill still fills the chat log; it does not resume the work.

Tell people before the outage: a question sent to mikan while it is stopped is not run when 2.0 starts, however recent it is. Version 1.8 answered the newest mention of the last hour after a restart; 2.0 does not. After the upgrade, mention mikan again, or send the message again in the DM.

The first start of 2.0 does not record what was said in Slack during the outage. A conversation's history is read at startup only after that conversation has received a message on 2.0. From the next restart on, its newest messages are read into the chat log; they are recorded and never answered.

## 2. Verify the old engine has no managed containers

Keep the old service stopped. Record the engine, connection and user the old service actually used. A successful check on the wrong Docker context, socket, or nerdctl namespace does not count. Check each old engine target that could still contain legacy sandboxes. If a target is shared, confirm all managed containers belong to instances covered by the outage before running the removal.

Office logs from 1.8 may contain session, desktop, or admin link URLs. Once every 1.8 daemon is stopped, those links no longer work: their tokens were kept only in the issuing process. No cleanup is required, though you can remove the URLs before sharing or exporting logs. Provider grants are separate; revoke them in [step 3](#3-retire-shared-access-and-review-settings). In 2.0, session and desktop command replies are not written to Office history, and registered link tokens are redacted on new Office log writes, including backfill. Existing logs are not rewritten.

Inventory containers (including stopped ones) and networks on the recorded connection. The labels select candidates, not owners. For example, on Docker:

```bash
engine=(docker --context acme-mikan)
"${engine[@]}" ps -a --no-trunc --filter label=mikan.managed=true --filter label=mikan.sandbox=image
"${engine[@]}" network ls --no-trunc --filter label=mikan.managed=true --filter label=mikan.sandbox=image
```

For each candidate, verify its full ID, registered office key in the old state root, exact writable office bind source and destination, and attached network ID against the stopped instance's service configuration. Record its endpoints and subnet. Preserve any required container-local data before removal. Another workspace can use the same key and name. A legacy bridge has no workspace label: leave an orphan untouched unless an earlier corroborated inventory proves that exact engine and network ID belongs to this instance. If uncertain, stop and resolve with the operator.

On the recorded engine, retire only the individually verified container by full ID (`rm -f "$CID"`). Confirm no remaining container references its bridge, including stopped containers, and the inspected bridge has zero endpoints. Remove only that verified bridge (`network rm "$NID"`). Never prune or bulk-remove a label selection. Provisioning creates a fresh workspace-labelled `/28`; it does not adopt or relabel legacy networks. Re-list and verify that the retired IDs are absent before starting 2.0. Other workspaces' resources should remain intact.

Version 2.0 mounts the packaged OCI helper from the host read-only, verifies its bytes on startup of each connection, and sends the connection secret on standard input. A pre-existing container without the expected mount cannot start a helper; do not reuse it.

## 3. Retire shared access and review settings

- Keep a restricted backup of state, configuration, and workspace. Remove `sandbox.defaultSharedVault` if set, and remove the old shared profile and verified copies of its credentials from live vaults and caches. Preserve unrelated files and personal workspace data. Once you have checked other consumers, revoke the retired grants at their providers before starting 2.0. Restoring files cannot restore revoked grants.
- Before enabling personal OpenConnector, stop the old writers and quarantine broad credentials outside every host configuration search path and guest mount. Check installation and conversation settings (including copied or renamed MCP entries), shared profiles, guest environment files and caches. On an offline copy, inspect the new host configuration and guest mount contents before admitting work.
- At the issuer, verify each candidate by **exact token ID**, the stopped installation's records, and every consuming daemon, job or other client. A token name, prefix or broad scope does not identify its installation. Retire only individually verified, no-longer-needed IDs with the consumers' approval. Check an unrelated installation still authenticates. Never empty the issuer inventory or revoke by name. If attribution is uncertain, leave the token alone and keep personal OpenConnector disabled.
- Rehearse rollback with the restricted backup: stop 2.0, preserve any new data separately, restore the paired workspace, state and configuration, and restart the recorded 1.8 version. Reissue any individually revoked credentials to their verified consumers before resuming intake; restoring a file does not reactivate its bearer.
- Edit installation-wide settings, skills, models, and installation MCP configuration on the host. The web admin portal no longer edits those; `/admin` in a DM manages only that DM.
- Review [installation MCP entries](/configuration/#mcp-servers). Never put credentials anywhere in an operator MCP entry. Structured credential fields and recognizable token shapes, including in arguments and URL paths, cause the entry to stay disconnected. Legacy per-conversation `mcpServers` entries also stay disconnected, even without credentials. Use OpenConnector for access to personal accounts.

## Read-only path preflight

**Upgrading from 2.0.0-beta.5?** Run the new binary's `office preflight` against a copy of the paired state and workspace before starting the new daemon. A successful `doctor` or zero bytes in `office storage` does not rule out old chat logs. For `legacy-chat`, follow [Host history cutover](#host-history-cutover), then repeat preflight. Do not run `mikan migrate` on 2.0.

After the 1.8 migrations, while all writers are stopped, run the **new** binary as the installation owner against the verified pair, preferably on a private rehearsal copy. Pass the workspace root, not one conversation directory. No daemon, Git command, repair or chat import runs.

```bash
mikan office preflight /srv/acme/mikan/workspace
```

Treat the output as private: it lists relative paths and reasons, not file contents. Exit 1 means review required or the scan failed. A rejected root (including a different owner) must be investigated; do not apply recursive permission changes. Two unmarked legacy roots still require independent verification.

- `old-link`: a first-level `scratch` checkout points to another first-level checkout under the old guest path. Its backlink matches and `HEAD` and `index` exist. That is not proof of repository health. `incomplete-link` can also mean a surviving backlink points to a nonempty checkout directory that has lost its `.git` pointer. Investigate `incomplete-link` and `other-link` individually. Never guess a parent, recreate a missing pointer from the finding alone, prune or batch-rewrite pointers.
- `shared-path` or `office-path`: review literal references in global and local `MEMORY.md`, direct skill Markdown files and `skills/<name>/SKILL.md`. `shadowed-path` means a local directory or file could take the place of the old office or public path. Do not blindly replace strings.
- `legacy-chat`: follow the cutover below. `unavailable`, `missing-office` and `unregistered` require checking paths, access and ownership. A symlink or inspected text file larger than 1 MiB is not followed or read as ordinary input. The per-file scan bound is not a limit on the user's files.

Run `mikan office preflight` against both the stopped original and the restored pair **before starting a daemon on the copy**. A byte-for-byte copy can still change file identities.

- `personal-schedule-unmatched`: a surviving file no longer matches the registration. It will not fire as registered. Keep the original offline, check for a replacement, then have the original owner verify the destination and recreate only missing future tasks in their DM if switching to the copy.
- `schedule-replay-risk`: a pending immediate or one-shot notice and its copied file can produce two runs. Stop and reconcile delivery and external effects before restarting. Do not edit journal IDs, grant a copied file access or replay work of unknown outcome.

This check cannot prove a restore is complete. Compare an independent inventory too: deleted files, accepted notices and completed effects are outside this check.

Exit 0 only covers these checks. Inspect nested checkouts, other scripts, virtual environments, scheduled actions, hooks, credentials and old session references separately. Verify that local commits, staged and unstaged changes, ignored files and pending deliverables survive on a disposable copy.

For a confirmed old link, test Git's own `worktree repair` **inside an isolated new-layout guest** on the copy, not against host paths or the original. When both checkouts moved, name the verified linked checkout explicitly; running `worktree repair` with no path can leave it broken. Substitute the two verified guest paths:

```bash
git -C /workspace/scratch/main worktree repair /workspace/scratch/task
```

If the linked checkout's `.git` pointer is missing, stop and compare against the matched backup before attempting repair. Do not run untrusted code or enable credentials. Verify each linked checkout independently. Rehearse restoring the unchanged pair in the old layout before switching.

## Host history cutover

Do this **once**, after stopping all writers and retiring old containers, before starting this build. This also applies to earlier 2.0 previews. Keep a verified, offline backup of both directories. The daemon never imports guest-writable files on startup.

1. Inventory each `<workspace>/<officeKey>/log.jsonl` against the original installation's office registry. Check the platform and exact key. Review the provenance of old logs: the old guest could edit them. Resolve unknown offices, links, unexpected ownership or malformed records manually. Do not move nested project files of the same name.
2. For each verified regular, single-link source, copy its exact bytes to `<state>/conversations/<officeKey>/log.jsonl` as the daemon user. Use private directories (0700), a new file (0600), **exclusive creation**, and no symbolic links in either path. Never overwrite, concatenate or deduplicate existing histories. If the destination exists, stop and reconcile using the backup.
3. Compare source and destination byte for byte, verify owner, permissions and office counts, and flush the copies to disk. Only then archive the originals outside **all** mounted paths. If interrupted, inspect both locations before resuming. Do not start either version with mixed data.
4. First startup refuses remaining office-root logs, then records the completed check in host state (`host-chat-v1`). Never create that record by hand. Subsequent guest-created files cannot replace host history. Verify an old message with the `history` tool's `chat` action and verify a new message appears only on the host. Other conversations' chat can no longer be searched. Session databases and attachments do not move.

For rollback, stop all writers, preserve the failed cutover separately, then restore the **matched pre-upgrade backup** and previous binary. Do not point an older daemon at upgraded data.

## Check saved sandbox paths

Review scripts, skills, scheduled instructions, symlinks and configuration that use absolute guest paths before resuming work. Host directories and office keys do not change. A changed mount plan can replace the container; preserve required container-local files before cutover.

| Previously inside the container | Now                                           |
| ------------------------------- | --------------------------------------------- |
| `/workspace/<office-key>/`      | `/workspace/` (the working directory)         |
| `/workspace/MEMORY.md`          | `/shared/MEMORY.md` (read-only)               |
| `/workspace/skills/`            | `/shared/skills/` (read-only)                 |
| `/workspace/public/`            | Removed; attach the file in this conversation |

**The old shared memory and skill paths now refer to local, writable files.** Do not assume that an existing path is still the shared version. Use relative paths for local work. No compatibility links or automatic edits are made. Attachments must be sent from the conversation's own workspace, not directly from shared mounts.

## Personal Git and existing workspaces

Existing DMs keep their files. After the person runs `/pi-login github` and confirms the account, `git` and `gh` work in that DM as they did in 1.8, but the token no longer enters the sandbox. Commits use that person's GitHub identity even if an old repository is configured with a shared author. Remove tokens left in remote URLs or files; mikan does not search for them.

Scripts already in a DM can act on GitHub as its owner while the account is linked, as in 1.8. `/pi-login forget github` stops it.

## 4. Start and re-link

Install the approved 2.0 build and start with the reviewed service configuration. Chat, workspace files and local reminders work without OpenConnector. Leave both OpenConnector variables unset to run without personal accounts, or follow [Personal accounts](/sandbox/vault/) to enable them.

Use `/pi-login` in your Slack DM or `/login` on Discord and Telegram. A channel invocation directs you to a DM instead. Slack messages marked as app-posted do not start personal turns, even if posted on behalf of a user.

Old personal logins and ad-hoc environment keys are not imported into the personal vault. Everyone who needs linked access must run `/login` again **in their DM**. Login links are short-lived, single-use, and personal. Never open someone else's link. After connecting, check the DM confirmation for the provider account if the provider reported it.

Use supported OpenConnector actions for linked services, including GitHub. Linked tokens are not passed to the sandbox in environment variables or files. `git` and `gh` in the DM reach GitHub through the host, which adds the credential; this needs an OpenConnector build with [Git over HTTPS](https://github.com/geminixiang/mikan/blob/main/docs/testing/github-computer.md). Verify with a harmless supported action in a DM that the linked account works, and that the same sender in a channel cannot use it. Recreate needed schedules in the correct DM. A verified owner button can start work only in its existing DM: it must match the issuing message and action, be clicked by the owner, and be unexpired and unused.

When the personal vault first starts, it generates a signing key in `~/.mikan/personal-vault/`. Include it in subsequent restricted backups of that directory. Restore the key together with the matching vault data. If the key is lost, mikan quarantines old personal grants and creates a new key; users can restore access by running `/login` again in their DMs.

Conversations no longer read other channels' working files. Before upgrading, search saved scripts, skills and schedules for `/workspace/public/` and copy the files they need into their own conversation. The original files stay in the channel that owns them.
