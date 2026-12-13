# GitHub from a DM computer (beta)

Use your own verified DM and a canonical HTTPS remote, e.g. `https://github.com/acme/example.git`. Confirm the GitHub account in that DM after `/login github`. A channel gets no personal identity, even when you sent the message there. Don't enter a token at a git prompt or run `gh auth login` in a shared computer.

| What you see                               | What to do                                                                                                                                                                                                               |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 401, reconnect, or git asks for a username | Reconnect and confirm GitHub in your verified DM. If it still fails, give the operator the status, not a token or a debug trace.                                                                                         |
| Git push isn't enabled here.               | No action is needed for normal chat. For personal pushes, ask the operator to enable GitHub egress with a git-capable OC installation. Don't switch credentials.                                                         |
| Redirect, CONNECT or certificate failure   | Check the remote with `git remote get-url origin`. Use the canonical GitHub HTTPS URL, not SSH, LFS or a redirect. Ask the operator to verify the sandbox image trusts the egress certificate. Don't disable TLS checks. |
| Request too large (413)                    | Check the remote branch or PR before retrying. Reduce the size of the request; the sandbox accepts at most 4 MiB per request.                                                                                            |
| Timeout or other failed write              | Check the remote branch or PR first. A failed response does not prove the write failed.                                                                                                                                  |

For a disposable installation, build the trust image with `node scripts/build-github-egress-image.mjs BASE_IMAGE TEST_IMAGE PUBLIC_CA_PEM`. Use that image for the sandbox. Under the daemon's state directory create a private `github-egress/` directory (0700), owned by the daemon, containing `leaf.pem` and `leaf-key.pem` (0600). Use a non-CA server leaf for `github.com` and `api.github.com`, signed by the trusted CA. Never put the CA signer, a runtime bearer or a GitHub credential in this directory or image. Restart after replacing the leaf. Omitting the directory leaves existing installations without personal GitHub egress.

Patched OC `48992009` has no expiration field on stored runtime tokens. The host starts deletion after 120 seconds at the latest while it is running. Forget, idle and replacement wait for OC to confirm the exact token is absent; a failed delete is not successful cleanup. After a daemon crash, the token can remain in OC until reconciliation. Restart the same pinned deployment with its private mint journal intact before resuming work. If recovery cannot confirm deletion, stop and have the operator reconcile the issuer inventory; do not delete the journal or switch credentials.

The default sandbox image explains disabled GitHub HTTPS pushes locally; rebuild the image to pick up the helper. Enabled DM computers override that default with their own loopback proxy. The loopback test needs Docker, a cached sandbox image containing git, gh and Node (`MIKAN_TEST_SANDBOX_IMAGE`), host git and openssl, and the patched OC checkout with dependencies installed. It runs `git clone`, `git push`, and `gh pr create` in two network-isolated containers against a local TLS mock using synthetic credentials:

```sh
MIKAN_TEST_GITHUB_OC_CHECKOUT=/path/to/patched-open-connector \
  npx --no-install vitest run --config .config/vitest.e2e.config.ts e2e/egress/owner-github.e2e.ts
```

A local pass proves behavior against the fixture issuer and mock GitHub. It is not an authorized staging push to GitHub, an independent review, or a production migration.
