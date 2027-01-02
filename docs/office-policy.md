# Office authorization

An Office is the files, sessions and computer of one platform conversation. Its address identifies the destination. It does not authorize a caller. The host checks the sender, installation, work and destination separately. A copied message, a filename or an asserted user ID cannot grant access.

## Which account can act?

An [SSH-bound DM](adr/0064-ssh-projects.md) uses its operator-selected OS account, not the managed credentials below. The account controls the machine's access, including files outside the working directory. Only a verified owner request can start work there. Session View is read-only. A channel handoff requires Start in the DM and manual sharing of the result. The following defaults describe managed computers.

- **Live Slack DM only:** [Google Cloud MCP](adr/0062-personal-cloud-mcp.md) needs separate account confirmation. Enabled tools can write or delete resources as the owner. Neither package access nor a personal schedule grants this authority.
- **Verified one-to-one DM:** the owner can link a personal account in that DM. Mikan keeps managed credentials on the host. A linked GitHub account enables [native Git and gh](adr/0043-login-gives-git-in-dm.md) in the DM computer. Scripts there can use that access too. [Artifact Registry metadata](adr/0056-personal-repository-reads.md) uses a separate read grant in a live Slack DM. After [computer access](adr/0059-native-package-reads.md) is confirmed, all processes there can read packages from approved repositories, including build scripts.
- **Channel:** members share the computer. Mikan never supplies a member’s personal connection there. An operator can bind [GitHub App reads](adr/0045-team-github-app.md) or [Metabase access](adr/0053-team-metabase-reads.md) to a specific internal Slack channel. Restrict the account at the provider. SQL is not inherently read-only.
- **Personal work requested in a channel:** the [Slack handoff](adr/0055-channel-work-continues-in-dm.md) needs the requester’s **Start** in their DM. They decide separately whether to post a verified PR title and link back. The original request determines the destination, not the repository.

These are Mikan’s defaults, not a ban on [native sign-in](adr/0054-channels-read-your-dm-writes.md). Anyone using the same shared computer may be able to use accounts signed in there. Forgetting a Mikan connection does not clear an independent native login, delete local files or undo completed operations.

## What crosses an Office boundary?

- Only the Office’s own files are writable at `/workspace`. Shared memory and skills are read-only. [Other offices are not mounted](adr/0042-no-cross-office-files.md). Share a file by posting it. Threads share files, not automatic transcript updates.
- A Session View link can allow input to its bound session. Neither it nor an Admin link grants the issuer’s personal identity. The operator configures host MCP and team bindings. A personal connection authorizes only the verified owner’s admitted work.
- Jobs and schedules do not inherit the current turn’s tools. [Office events](adr/0060-office-events-in-the-originating-session.md) share the originating session’s context but never act as the requester. Only an [explicit personal schedule](adr/0061-one-event-tool.md) in a verified DM binds a scheduled task to the owner. Editing a schedule cannot add personal access.
- A recurring Slack Metabase report needs an approved file and v2 definition hash covering the channel and any thread. A changed definition loses access.

See [state and recovery](architecture.md#state-and-recovery) for interrupted work and delivery. Never repeat a write whose outcome is unknown.
