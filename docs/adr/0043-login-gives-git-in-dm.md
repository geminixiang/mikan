---
status: accepted
---

# Logging in to GitHub is enough to use git and gh in a DM

2026-12-24. In 1.8, `git` and `gh` worked in a DM after login because the token was placed in the container. 2.0 kept the token out but required an operator to create a certificate authority, build an image and place key files. It also refused every DM that existed before 2.0, and replaced the computer when someone logged in. In practice nobody had a working `git` after login.

## Decision

The host never puts its GitHub credential in the container. The host adds the credential to requests that `git` and `gh` send to GitHub. Within that rule, a verified DM owner who linked GitHub needs no other setup:

- The daemon creates a self-signed leaf certificate at startup, valid only for GitHub host names. The key stays in memory. It cannot sign other certificates.
- The host installs the public certificate and a `gh` launcher in the running container, and passes `git` settings with each command. Logging in, idling or restarting does not replace the computer.
- Commits use the linked account's name and noreply address, including in repositories configured with a shared author.
- An existing DM is treated like a new one. No fresh-workspace check applies. [Account confirmation](0044-github-login-continuation.md) still applies. Channels and other people get no personal access.

These settings apply to Mikan-managed Git access. The sandbox still allows [native sign-in](0054-channels-read-your-dm-writes.md). Signing in separately does not switch the linked account; use `/pi-login forget github` in a Slack DM to unlink it before using a different native identity.

Rejected: returning to a token in the container; an extra confirmation or a fresh workspace for older DMs, because nobody can review old files by clicking a button and moving them interrupts work; an image and certificate per installation, because it is manual work that every operator must repeat.

## Compatibility

`/workspace`, `/shared`, the office key and sessions do not change. `publicSnapshotSeen` and `privateWorkspace` in installation records are ignored. The unreleased `github-egress/` directory and trust image are no longer used. SSH-style GitHub remotes are rewritten to HTTPS in a linked DM. Git LFS and release uploads are not supported.

A malicious file in a DM can use GitHub as its owner while the account is linked. It cannot read the token. This was also possible in 1.8, where the token itself could be copied.

## Migration

Deploy an OpenConnector build with [Git over HTTPS](0048-github-transport-grants.md) and [account permissions](0046-paired-github-apps.md) that cover the repositories. Each person logs in once in their DM. No files are moved.

## Rollback

An earlier 2.0 beta ignores the linked account for `git` and `gh`. No state conversion is needed.

## Evidence

`e2e/egress/owner-github.e2e.ts` runs two DM computers against a local OpenConnector and a GitHub stand-in that checks the account. It covers push, clone with and without `.git`, shallow and partial clones, submodules, renamed repositories, tags, force push, four clones at once, a 9 MB push, fetch with a compressed request, an SSH-style remote, a pull request, `gh` paging, diffs, logs and binary downloads, author identity over a repository configured with a different shared author, refusal for another person's repository, revocation, the same container throughout, and a search of files and process environments for secrets. `src/test/workspace-isolation.test.ts` covers a DM with older records and refuses a channel. `src/test/egress-provisioning.test.ts` checks that login, idling and restart keep the container. No request was made to the real GitHub.

## Removal condition

Checked on 2027-03-31: if fewer than 3 people have used `git` or `gh` through a linked account in the previous 30 days, remove the GitHub egress path. Replace the OpenConnector change when upstream offers an equivalent route. Secrets stay out of containers either way.
