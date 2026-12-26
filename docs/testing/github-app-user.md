# GitHub App user attribution: live QA, 2026-12-26

**Result: viable for native Git and `gh` in the tested path, not a guarantee of a visible badge on every GitHub page.** This is not the default DM configuration. Do not enable writes on the separate channel App. No PR text rewriting or commit trailer was used.

## What was tested

A private GitHub App was installed on one selected private test repository. Repository permissions: Contents, Issues and Pull requests read/write, Metadata read. Webhooks and device flow disabled; expiring user tokens enabled. A human authorized the App in the browser. An isolated local OpenConnector (OC) instance used the GitHub OAuth provider and its normal callback. The resulting connection was active in the requested personal scope and reported the user, even though traditional OAuth scopes were empty. GitHub App access is the intersection of user permissions, App permissions and installation access. The App client secret stayed on the host; this flow did not require the App signing key.

An isolated Docker computer without external networking ran `git` and `gh` through the Mikan host relay and OC. The test harness supplied the admission, not a Slack event. It pinned the connection and verified the expected personal account. Mikan `ba5be985`, local OC `4eb53d12` (v1.13.0 plus the unreleased Git transport). Identity lookup, private clone, fetch, a new branch, commit, push, issue, pull request and comments succeeded. The author and committer resolved to the user's GitHub account; no inference about push audit events or contribution counts.

## Receiver checks

| Object                                   | GitHub API                                                                                                                      | GitHub web UI in the tested browser                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Issue and issue comment                  | User login and `performed_via_github_app.id` matched the expected user and App                                                  | Both showed `with` and the App name                                                   |
| Pull request and PR conversation comment | The issue representation of the PR and its issue comment had the same user and App ID. The pull endpoint omitted the App field. | The user appeared, but no equivalent visible `with` text was observed for either item |

Check `GET /repos/{owner}/{repo}/issues/{number}` for **both** issue and PR creation and `GET /repos/{owner}/{repo}/issues/comments/{comment_id}` for conversation comments. Do not substitute `GET /user` or a commit's author for these checks. The official example is a comment, not a UI contract for every client. Inline code reviews were not tested.

## Lifetime and cleanup

A test-only process hook forced OC's existing refresh branch early once per isolated process. Two such boots changed the stored connection revision and each succeeded at user lookup, clone and fetch. An unmodified restart read the same repository again. This exercised live renewal and persistence, not natural expiry, failed refresh, token-value comparisons or multi-host races. OC reported `revoked: done` after disconnect with revocation on this dedicated test connection. Inventory then had no connections, and the test refused to start. This is not independent proof that every provider token or the underlying user consent was invalidated. The original QA OAuth and team connections remained separate.

Closed the test PR without merging and closed the issue, retaining them and their comments as evidence. Deleted the exact temporary branch with a lease; the base SHA was unchanged. Removed the test containers, verified zero temporary OC runtime tokens, and stopped the isolated OC. The private App registration and installation remain test-only.

## Before adoption

Test the complete Slack DM enrollment and confirmation path with an App user credential, OC action-level scope handling, two independent GitHub users, and expected denial outside selected repositories. Decide whether the narrower installation boundary is acceptable before replacing the current OAuth App. Do not assume that the stock OC supports native Git transport. Provider-side permission changes and full grant revocation require their own verification.

References: [GitHub user-to-server attribution](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user), [user token refresh](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens), [GitHub App permissions](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app), [OC GitHub provider](https://github.com/oomol-lab/open-connector/tree/v1.13.0/src/providers/github).
