---
title: Personal accounts
description: Link and manage personal OpenConnector accounts in a DM.
---

Run `/login` in your DM to see supported services, `/login <service>` to connect, and `/login forget <service>` to unlink. When personal accounts are unavailable, `/login` says so. The enrollment link is personal, short-lived, and single-use. Never open someone else’s link. After connecting, the DM confirms the provider account when the provider returns its identity.

mikan uses the owner’s linked accounts for supported OpenConnector actions within that DM. Channels do not get those credentials. Linked tokens are not passed as sandbox environment variables or files, and linking does not sign the sandbox CLI in. Legacy vault entries and arbitrary environment keys are not personal connections in 2.0.

On its first enabled start, the personal vault generates a private signing key. Back it up with the rest of `~/.mikan/personal-vault/`. If it is lost, mikan quarantines old grants and generates a new key; re-link with `/login` in your DM.

See [Configuration](/configuration/#mcp-servers) and [the 2.0 upgrade guide](/upgrade-2.0.0/).
