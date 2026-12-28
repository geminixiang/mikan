# GitHub from a DM computer (beta)

Use your own verified DM and a canonical HTTPS remote, e.g. `https://github.com/acme/example.git`. In Slack, Mikan can offer **Connect GitHub** when the task needs it. Open your own button within ten minutes and submit the browser form to start OAuth. In the original DM, check the GitHub account before choosing **Confirm and continue** or **Cancel**. If prompted for a confirmation command instead, use only the one in that DM. Cancel stops activation in Mikan; it does not remove the connection from OpenConnector. If the link expires, the daemon restarts or no button appears, use `/pi-login github` in the DM (`/login github` on other platforms). Only a proactive login with an identified account can continue a text request automatically. If another tool ran, a later request superseded it, or the outcome is unclear, check what already happened before asking Mikan to proceed.

In Slack, if asked to **Start** a channel request in your DM, confirm it there. Posting the resulting pull request back is a separate choice. Mikan never gives a channel your DM's linked account. Signing in yourself on a shared computer is not the default: anyone sharing that computer could then use that account, and Mikan cannot sign you out or revoke those credentials.

| What you see                                          | What to do                                                                                                                                                                                                                                   |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 401, reconnect, or git asks for a username            | Reconnect and confirm GitHub in your verified DM. Do not enter a token at a prompt. If it still fails, give the operator the status, not a token or a debug trace.                                                                           |
| Git over HTTPS is not supported on this installation. | The connector has no Git transport. Ask the operator to enable GitHub egress with a git-capable OC installation. Don't switch credentials.                                                                                                   |
| GitHub could not find this (404)                      | Check the name and that your linked account can see it there. GitHub answers the same for a repository that is missing, one your account cannot see and one the App cannot reach, so mikan cannot tell which. Reconnecting is not asked for. |
| GitHub refused this request (403)                     | The linked account may lack permission, or the repository may be archived or restricted by its organization. Check it on GitHub.                                                                                                             |
| GitHub is not answering right now. (503)              | A 503 alone does not say whether a write was sent. Check the remote branch or PR. Do not repeat the write while its outcome is unknown.                                                                                                      |
| Redirect, CONNECT or certificate failure              | Check the remote with `git remote get-url origin`. Use a GitHub HTTPS URL, not LFS. Don't disable TLS checks.                                                                                                                                |
| Request too large (413)                               | Check the remote branch or PR before retrying. Reduce the size of the request; the sandbox accepts at most 4 MiB per API request and 128 MiB per push.                                                                                       |
| Timeout or other failed write                         | Check the remote branch or PR first. A failed response does not prove the write failed.                                                                                                                                                      |

No certificate or image setup is needed. At startup mikan creates a certificate for GitHub hosts only; its key exists only in the daemon's memory. When a linked owner's DM runs, mikan installs the public certificate and a small `gh` launcher in that container. Only `git` and `gh` traffic to GitHub uses them.

Personal `git` and `gh` need a compatible OpenConnector build. Mikan detects the binary Git over HTTPS contract from `/openapi.json` at startup; restart Mikan after replacing OpenConnector. Test the exact upstream main commit with the required patches. The repository-scoped transport rejects redirects: after a rename, verify the new repository and update the remote URL. Check remote refs before retrying any uncertain push. Test `gh` diff separately: Git transport support alone does not guarantee REST media negotiation. See [ADR 0048](../adr/0048-github-transport-grants.md) for transport variants and compatibility. Supported OpenConnector actions can still work without native Git transport.

The patched OpenConnector has no expiration field on stored runtime tokens. The host starts deletion on completion or cancellation. The 120-second timer is an idle timeout, not a maximum token lifetime: each streamed response chunk resets it. Forget, idle and replacement wait for OC to confirm the exact token is absent; a failed delete is not successful cleanup. After a daemon crash, the token can remain in OC until reconciliation. Restart the same pinned deployment with its private mint journal intact before resuming work. If recovery cannot confirm deletion, stop and have the operator reconcile the issuer inventory; do not delete the journal or switch credentials.

## Local integration test

The loopback test needs Docker, a cached sandbox image containing git, gh and Node (`MIKAN_TEST_SANDBOX_IMAGE`), host git and openssl, and a compatible OC checkout with dependencies installed. It runs `git clone`, `git push`, and `gh pr create` in two real DM computers against a local TLS mock using synthetic credentials:

```sh
MIKAN_TEST_GITHUB_OC_CHECKOUT=/path/to/patched-open-connector \
  npm run test:e2e -- e2e/egress/owner-github.e2e.ts
```

A local pass verifies the fixture issuer and mock GitHub, not live provider behavior.

## Verify GitHub App attribution before rollout

With project owner and operator approval and an isolated test repository, test two independent DM users. Confirm the expected personal identity in each DM, denial outside the App's selected repositories, and that the channel's separate App can read only what it is bound to. Disconnect one personal account and verify the other DM and team read still work. Never enable writes on the team App. See [ADR 0046](../adr/0046-paired-github-apps.md) for the paired configuration.

For an issue or pull request opened through the personal App, check the user and `performed_via_github_app.id` on `GET /repos/{owner}/{repo}/issues/{number}`. For a conversation comment, use `GET /repos/{owner}/{repo}/issues/comments/{comment_id}`. The pull endpoint and GitHub's web UI need not show the same attribution; neither `/user` nor a commit's author proves which App performed the action.
