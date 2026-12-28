---
title: GitHub
---

Use OpenConnector to link an account in your DM. Run `/login` to see available services.

Send `/login github` (`/pi-login github` on Slack) in your DM and confirm the account. From your next message, `git` and `gh` in that DM work as you over HTTPS, and new commits use your GitHub name and noreply address. SSH-style GitHub remotes are sent over HTTPS. There is nothing to set up in the sandbox: your token stays on the host, which adds it to requests for GitHub. Channels do not inherit your DM login. If you sign in separately on a shared computer, others can use that account.

The operator needs an OpenConnector build with [Git over HTTPS](https://github.com/geminixiang/mikan/blob/main/docs/testing/github-computer.md). Without it, linked accounts can use GitHub actions but not `git` or `gh`. Git LFS, release uploads and transfers over 128 MiB up or 1 GiB down are not supported. The GitHub adapter’s host identity is separate.

See [Personal accounts](/sandbox/vault/) and [Upgrade to 2.0](/upgrade-2.0.0/).
