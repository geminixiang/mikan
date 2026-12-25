# GitHub from a DM computer (beta)

Use your own verified DM and a canonical HTTPS remote, e.g. `https://github.com/acme/example.git`. In Slack, Mikan can offer **Connect GitHub** when the task needs it. Open your own button within ten minutes and submit the browser form to start OAuth. In the original DM, check the GitHub account before choosing **Confirm and continue** or **Cancel**. If prompted for a confirmation command instead, use only the one in that DM. Cancel stops activation in Mikan; it does not remove the connection from OpenConnector. If the link expires, the daemon restarts or no button appears, use `/pi-login github` in the DM (`/login github` on other platforms). Only a proactive login with an identified account can continue a text request automatically. If another tool ran, a later request superseded it, or the outcome is unclear, check what already happened before asking Mikan to proceed. A channel gets no personal identity, even when you sent the message there. Don't enter a token at a git prompt or run `gh auth login` in a shared computer.

| What you see                               | What to do                                                                                                                                                       |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 401, reconnect, or git asks for a username | Reconnect and confirm GitHub in your verified DM. If it still fails, give the operator the status, not a token or a debug trace.                                 |
| Git push isn't enabled here.               | No action is needed for normal chat. For personal pushes, ask the operator to enable GitHub egress with a git-capable OC installation. Don't switch credentials. |
| Redirect, CONNECT or certificate failure   | Check the remote with `git remote get-url origin`. Use a GitHub HTTPS URL, not LFS. Don't disable TLS checks.                                                    |
| Request too large (413)                    | Check the remote branch or PR before retrying. Reduce the size of the request; the sandbox accepts at most 4 MiB per API request and 128 MiB per push.           |
| Timeout or other failed write              | Check the remote branch or PR first. A failed response does not prove the write failed.                                                                          |

No certificate or image setup is needed. At startup mikan creates a certificate for GitHub hosts only; its key exists only in the daemon's memory. When a linked owner's DM runs, mikan installs the public certificate and a small `gh` launcher in that container. Only `git` and `gh` traffic to GitHub uses them.

OpenConnector needs a Git over HTTPS route that upstream does not have. The local prototype is based on v1.13.0 and has not been released; mikan detects it from `/openapi.json`. Without it, personal `git` and `gh` stay unavailable.

The patched OpenConnector has no expiration field on stored runtime tokens. The host starts deletion on completion or cancellation. The 120-second timer is an idle timeout, not a maximum token lifetime: each streamed response chunk resets it. Forget, idle and replacement wait for OC to confirm the exact token is absent; a failed delete is not successful cleanup. After a daemon crash, the token can remain in OC until reconciliation. Restart the same pinned deployment with its private mint journal intact before resuming work. If recovery cannot confirm deletion, stop and have the operator reconcile the issuer inventory; do not delete the journal or switch credentials.

The loopback test needs Docker, a cached sandbox image containing git, gh and Node (`MIKAN_TEST_SANDBOX_IMAGE`), host git and openssl, and the patched OC checkout with dependencies installed. It runs `git clone`, `git push`, and `gh pr create` in two real DM computers against a local TLS mock using synthetic credentials:

```sh
MIKAN_TEST_GITHUB_OC_CHECKOUT=/path/to/patched-open-connector \
  npx --no-install vitest run --config .config/vitest.e2e.config.ts e2e/egress/owner-github.e2e.ts
```

A local pass proves behavior against the fixture issuer and mock GitHub. It is not an authorized staging push to GitHub, an independent review, or a production migration.
