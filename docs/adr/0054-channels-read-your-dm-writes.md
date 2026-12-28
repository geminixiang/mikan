---
status: accepted
---

# ADR 0054: Channels read GitHub; work that needs your account moves to your DM

Date: 2026-12-27. Builds on [ADR 0037](0037-credentials-follow-the-sender.md), [ADR 0043](0043-login-gives-git-in-dm.md) and [ADR 0045](0045-team-github-app.md). It changes no authorization.

## Decision

Mikan offers capabilities and defaults; it does not decide how people use their computer. By default a channel reads what an operator bound for it, and work that needs a person's own GitHub account is done in that person's DM. Three boundaries cannot be turned off: nobody is handed another person's account, a credential the host keeps never leaves the host, and a write whose outcome is unknown is not retried or called retryable.

In a linked DM, `git` and `gh` now say what GitHub answered instead of `502 GitHub request failed`: a 403 is reported as a refusal that may be permission, an archived repository or an organization restriction; a 404 as not found or not accessible to the linked account; a 429 or 5xx before any write was sent as "try again later" with 503. None of these asks the person to sign in again, and none claims a cause the host cannot see. Only a 401 asks to reconnect, as before. A write that was sent keeps "check GitHub before retrying". An installation without Git transport says so instead of `Git push isn't enabled here.`

A status message is not permission to replay a write. Reconcile an uncertain outcome with the remote before deciding what remains to do.

**Exception: a member signs in on the channel computer themselves.** Not the default, not forbidden. A channel computer is an ordinary computer, and a member who asks can use GitHub's own sign-in there. Mikan does not suggest it, keeps no such credential and cannot revoke it; the person signs out or revokes it at GitHub. The computer is shared, so anyone in the channel can then act as that person, and the credential stays in the container. It changes no host decision, and nothing detects or blocks it.

**No channel write bot.** A draft gave a bound channel a second GitHub App that could push `mikan/*` branches and open pull requests. It was dropped before it ran: every member, and any text injected through repository content, would act as one bot; the host cannot tell processes in a shared container apart; force pushes can only be stopped by GitHub rulesets each operator must get right; OpenConnector reports an installation's permissions as of the day it was connected; and a person's own DM already does this under their own name.

## Compatibility

No setting, environment variable, state or dependency changes. Scripts that matched `GitHub request failed` for a 403 or 404, or for a 429 or 5xx before a write was sent, or that matched `Git push isn't enabled here.`, no longer match. Every other sentence is unchanged. The compatibility examples in `src/test/compatibility-v2.test.ts` are untouched.

## Migration

None.

## Rollback

Install the previous build. This change writes no state.

## Evidence

Synthetic only; no request reached GitHub. `src/test/github-computer-egress.test.ts` covers each status on clone, push and API, and a sent write that is refused, unanswered or dropped. `src/test/github-egress-cli.test.ts` runs real `git` and `gh`. `e2e/egress/owner-github.e2e.ts` runs a DM computer against an OpenConnector checkout and a GitHub stand-in answering 401, 403, 404 and 503. GitHub documents that it answers 404 instead of 403 for private repositories it will not confirm, and that a clone's "Repository not found" means missing or no permission. That an HTTPS push without write access is answered 403 is not documented and was not verified.

## Removal condition

Checked on 2027-03-31: if 0 releases contain a hand-over from a channel to the requester's DM, reword the title and the default to what exists. Remove the exception if channel computers stop being shared.
