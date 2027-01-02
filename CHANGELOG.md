# Changelog

All notable changes to this project will be documented in this file.

The format is loosely based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
from 1.0.0 on. It covers the CLI, `settings.json`, `mikan.env`, and the state layout under
`~/.mikan`. The package exports no module from 1.6.0 on.
The GitHub adapter is experimental and excluded: its settings and conversation layout may
change in a minor release.

## [Unreleased]

### Fixed

- Let a private turn delegate coding tools to its own Pi subagent without granting another conversation or child access to account tools.

- Discover Google Cloud MCP tools in one session without refetching prior pages. Use `list_tools` with `server` and, optionally, an exact `tool` instead of the unreleased page cursor. Only eligible turns advertise the separate login. Cloud errors retain safe diagnostic hints without authorizing a retry. Upgrade the paired connector before enabling access.

- Retry a cancelled first setup with the same workspace. Check existing pairs before prompting, keep custom workspace paths in startup instructions and PM2, and check for the local state directory before rotating a Slack configuration token.
- In DMs, use the sole verified connection for GitHub, Workspace and Sentry when no name is supplied. Require a name for ambiguous or unsigned connections, including operator-provided defaults. Show numeric Sentry IDs for confirmation. An expired login no longer indefinitely blocks unrelated confirmed services.
- Explain that the Google Cloud link is for Artifact Registry, not general `gcloud` access. Mark job completions as `[JOB]` in the model input and return public job results to the originating Telegram topic or Discord reply.
- Warn in [office preflight](src/content/docs/upgrade-2.0.0.md#read-only-path-preflight) when a restored copy could silently lose a personal timer or duplicate a pending office reminder. No automatic repair or replay.
- Distinguish Slack DMs from shared channels before the model acts. Show the current GitHub sign-in state to the agent. Leave ordinary DM replies free of tool-count labels.
- After GitHub confirmation in a Slack DM, Mikan can offer Google Cloud sign-in for private dependencies. Cloud confirmation tells you how to continue without replaying the clone. An empty native credential list does not imply that the DM needs another login.
- Keep Slack restart recovery in the original conversation after a second interruption. Session View submissions stay in the transcript without posting a restart notice or answer to Slack.
- Keep the original requester when editing a reminder. Avoid collisions when creating several reminders in the same millisecond.
- Show incomplete GitHub reads and failed check lookups instead of treating them as complete or as non-PRs. Find existing pull requests for fork-qualified branches.
- Keep Discord DM classification after restart. Split long slash-command diagnostics without changing their visibility.
- Preserve unrelated files during stale registry lock cleanup and reject workspaces overlapping temporary credential storage.
- Skip empty attachment receipts when all downloads fail. Reject incomplete HTTP requests instead of passing partial bodies to handlers.

- Stop automatic resends after an unconfirmed Slack, Telegram or Discord setup notice. [Check older pending notices before rollback](src/content/docs/upgrade-2.0.0.md#upgrading-an-earlier-20-beta-interrupted-work-and-notices).
- Route suggested replies to the correct Telegram topic. Avoid triggering group replies on partial bot mentions.
- Honor telemetry settings supplied through the daemon’s `--env-file`. Include cache writes in the cost breakdown and show the provider total separately from catalog estimates.
- Report failed compaction instead of leaving the progress message on screen. Suppress duplicate diagnostics for settled submissions.

### Security

- Redact configured secrets in owner MCP results, including structured field names, and in public progress diagnostics.

### Performance

- Release idle conversation queues and drain bursts in FIFO order without shifting the remaining messages. Reserve Slack streaming capacity only when starting a stream.

- Read recent Slack auto-reply context from the end of the log. Sparse threads can still require a full scan; see [measurements and trade-offs](docs/research/whole-review.md).

### Changed

- Share the five-minute shutdown grace period between intake and active conversations. This leaves time under PM2’s six-minute stop deadline for cancellation, vault cleanup and telemetry. Drain long jobs before restarting; a slow intake shutdown leaves less time for other active turns.

- Immediate, one-shot and recurring [office events](docs/adr/0060-office-events-in-the-originating-session.md) now queue as system notices in the DM, channel, thread or topic where you created them. They share history and wait for other turns. Legacy files without a session suffix stay at the top level. Disable thread, topic and Discord message-reply timers before downgrading: older builds can post them at the top level.
- The agent uses [one `event` tool](docs/adr/0061-one-event-tool.md) for reminders and personal schedules. Even in DMs, reminders default to office events. For tasks that need your personal account, say so in your DM. You can change the time of an existing personal schedule without deleting it or changing its owner.
- **Reapprove Slack Metabase reports**, including top-level ones. Earlier hashes no longer grant access because the reports now see conversation history. Timers still run. Review the destination and text with `mikan office schedules` and [replace trusted approvals](docs/testing/team-metabase.md#allow-a-recurring-schedule) with the new v2 hashes.
- In verified Slack DMs, link Google Cloud again to enable native `uv` and `npm` reads on the computer. All programs there can read packages from configured repositories while linked. Build scripts can run and downloaded files persist after unlink. This replaces disposable first installs and their approval cards. Upgrade the paired connector first.

### Added

- Optionally bind a verified Slack DM to an [existing project over SSH](src/content/docs/sandbox/ssh-projects.md) using Pi Env. No Radius, shared project mount or mirrored checkout. Read the account permissions and drain requirements before switching.

- Optional [Google Cloud MCP](src/content/docs/oauth/google-cloud-sdk.md#google-cloud-mcp) in live Slack DMs. Operators must upgrade both sides and configure a dedicated OpenConnector client. Sign in separately with `/pi-login google_cloud_mcp`: enabled tools can read sensitive data, change or delete resources and incur costs under your IAM permissions. Artifact Registry links do not change. Disable and revoke this access before downgrading.
- Ask Mikan in a Slack DM to connect Google Cloud or another configured personal OAuth service. Use the private sign-in button and confirm the account back in the same conversation. The existing login commands still work.

## [2.0.0-beta.12]

Prerelease for testing only. Do not deploy to production.

### Upgrade and rollback

- **From 1.8:** Before downtime, tell Slack users to resend mentions and DMs sent during the outage once 2.0 starts. Version 1.8 could run the newest mention from the last hour on restart; 2.0 will not. Drain Slack work before stopping 1.8: 2.0 cannot resume it from 1.8 receipts.
- Drain work, stop writers and verify a matched backup of state, workspace, configuration and OpenConnector (OC). From beta.11, Mikan updates the turn journal automatically. No Mikan account conversion is needed.
- **From 1.8:** Follow the [manual upgrade guide](https://geminixiang.github.io/upgrade-2.0.0/). Run `mikan migrate` only on 1.8.x. If interrupted, restore the matched backup rather than rerunning in place. Web admin no longer edits installation-wide settings, skills, models or MCP configuration. Edit them on the host; `/admin` manages only the current DM.
- **From beta.5:** Run the new binary’s `mikan office preflight <workspace-root>` on a matched copy of state and workspace. For `legacy-chat`, follow the [host history cutover](https://geminixiang.github.io/upgrade-2.0.0/#host-history-cutover), then repeat preflight before startup.
- Workspace and Sentry require the [OC fork](https://github.com/geminixiang/open-connector/commit/a626598983a4a2e32f18be6ae2801e0f91f60c49). Apply migrations through `0029_expected_accounts.sql` and upgrade **every OC worker before starting Mikan**. Older workers can ignore account restrictions. [Verify enforcement](https://geminixiang.github.io/sandbox/vault/#workspace-and-sentry-account-checks), then start Mikan. Sign in again in your DM if the account lacks a verified ID.
- To roll back, stop writers, preserve new work, reconcile and revoke affected grants, then restore matching backups and binaries together. Leave personal access disabled on older workers.

### Added

- Ask for an approved Artifact Registry repository’s name and format in a verified Slack DM. Use `/pi-login google_cloud` and confirm the account. Operators must configure `extra.garReadRepositories` on a compatible OC build. This grants neither downloads nor a sandbox Cloud login.

### Changed

- Scope personal Git over HTTPS to one repository and operation on compatible upstream OC. Migration `0028` grants no Git access to existing tokens. Restart Mikan after upgrading OC. Use canonical remotes: redirects are rejected. Channels do not inherit DM accounts or gain private cloning.
- Update Pi and Chord to 1.12.0. Keep the host and bundled Linux helper together. Node.js 24.15.0 remains the minimum.

### Security

- Bind Workspace and Sentry grants to the account confirmed in the DM. If verification fails and cleanup is confirmed, ordinary chat can continue without personal MCP tools. Discard unverifiable replies; check the provider before retrying because the action may have succeeded.
- Select team tools per turn. Queued Metabase reports cannot inherit approval for an edited schedule. Older runs without a recorded definition run without Metabase access.
- Reject chat commands in Session View. Use the original chat app instead. Keep viewer links private: a link does not verify the sender’s identity.
- Mask configured secrets in nested Code Mode shell results and file tool subjects. Omit proxy URLs from startup diagnostics.

### Fixed

- Match each request to its own Pi result. Opening a viewer or inspecting an office no longer cancels pending work before restart recovery. Prevent duplicate history imports on competing session opens.
- Preserve edits made while submitting in Session View. Flag unknown outcomes even after restart. Retrying the same unresolved submission on the same link returns `409`. Check the outcome before sending a new request.
- Keep Slack history in turn order, avoid duplicate DM handoff cards and verify the original account and thread before reporting a pull request. Fall back to a normal reply after a confirmed stream refusal, not a lost acknowledgement.
- Keep Discord replies and edits in their thread and Telegram messages and files in their topic. Resume unsent private reply parts after reconnect without resending unconfirmed parts.
- Prevent cancelled attachment tools from starting delivery after a timeout during file access. Preserve existing files on download collisions.
- Flag possible missing Git worktree pointers during preflight. Check the paired backup before repair.

### Known limitations

- Live multi-account access, Slack, Discord and Telegram delivery, and production-scale restore remain unverified on this beta. Restoring files does not undo external actions. Never repeat a write while its outcome is unknown.

## [2.0.0-beta.11]

Prerelease for testing only. Do not deploy to production.

For a fresh test install, run `npm install -g @geminixiang/mikan@2.0.0-beta.11`. For upgrades, stop the daemon and back up state and workspace together first. From beta.5 or 1.8, follow the [manual cutover guide](src/content/docs/upgrade-2.0.0.md). To roll back, stop the daemon and restore the matching backup and previous binary. Preserve newer work separately.

### Added

- In an internal Slack channel, Mikan can now send a request that needs your own GitHub account as a card in your direct messages with the request, its source and the repository. Press Start to run it there as yourself; when a pull request is open you can post its title and link back to the channel with one button. The channel no longer gives you a sentence to paste. See [ADR 0055](docs/adr/0055-channel-work-continues-in-dm.md).

### Changed

- In a DM with a linked GitHub account, `git` and `gh` now say what GitHub answered instead of `502 GitHub request failed` ([ADR 0054](docs/adr/0054-channels-read-your-dm-writes.md)). A 403 says GitHub refused the request and why that can happen. A 404 says it was not found or the linked account cannot access it. GitHub being unavailable or rate limiting before anything was written is a 503 that says to try again later. None of them asks you to sign in again. A write that was already sent still says to check GitHub before retrying, and a 401 still asks you to reconnect. An installation without Git transport now says that instead of `Git push isn't enabled here.`

### Removed

- Removed the GitHub `pushInsteadOf` redirect and its error-only helper from the sandbox Dockerfile. This does not grant GitHub access or change the linked DM relay.

### Fixed

- If GitHub access changes while a task is running, its next command using the managed environment stops rather than switching accounts. Start a new task to use the new settings. This does not stop processes already running.

- Starting a second Slack request for the same repository no longer redirects the first pull request to the second channel. Only the original task or its confirmed GitHub sign-in continuation can offer a button for the source thread. If Slack does not confirm delivery, mikan does not send a second button.

### Known limitations

- The 36 local Docker checks used simulated providers and the older beta.9 image. They did not exercise a rebuilt beta.11 image. The handoff flow ran on live Slack before the final routing fix; the same-repository routing fix was tested with simulated Slack only.
- Start and report buttons expire after 24 hours or a restart. If the report button is gone, share the verified PR link yourself. Channels do not inherit your sign-in or get private GitHub cloning through Mikan.
- If work is interrupted during a push or PR creation, check GitHub before continuing. Pi does not replay the interrupted shell call, but a resumed model can issue a new call with the same effect. This was reproduced with a scripted model and a simulated receiver.
- The image change requires a new sandbox. A linked DM still supplies Git and `gh` defaults. Removing the image redirect does not switch those tools to a separate native login.
- Managed Git requires a compatible OpenConnector build, tested with the [integration fork](https://github.com/geminixiang/open-connector/commit/18df426613ce2d8475735f8d1536643450704e17). Other beta.10 limitations still apply except for the GitHub error messages described above.

## [2.0.0-beta.10]

Prerelease for testing only. Do not deploy to production.

From beta.6 or later, stop the daemon, back up state and workspace together, then install this version. From beta.5, follow the cutover steps under beta.6 first. To go back, stop the daemon, restore the matching backup and reinstall the version that wrote it; conversations after the backup are lost.

### Fixed

- Slack history reads at startup and on joining a channel now wait as long as Slack's rate limit asks and try again, up to six attempts per request. Before, one rate-limited request dropped that conversation's history for the whole run, and it held back replies for the wait. A conversation that still cannot be read is named in the log with Slack's reason and is read again at the next start. Messages read from history are recorded and never answered, as before; requests that write to Slack are still sent once.

- A message recorded late, such as one sent while mikan was down and read from history after a newer message was already answered, now reaches the session's context once. Before, the session never saw it. Only messages from the session's first message onward are added; older history read later stays in the chat log, where the history tool finds it.

- In a channel with more than 200 threads among its newest messages, startup now reads the replies of the newest 200 threads instead of the oldest 200.

- A chat message recorded without a message ID enters a session once. Before, it could be added again at every later message, and it reset the point chat sync continues from.

- With Slack's thread reply mode, a follow-up in the thread now sees the answer the bot posted there. The answer reaches the thread's context when the thread starts or, if it is recorded later, with the next message, once.

- A Slack thread runs on its own queue from its first message. Before, the first turn of a new thread waited behind the channel's turn, and a long first turn held up unrelated top-level messages.

- A new thread no longer waits silently for the channel's current run when its root message is already in the chat log. It waits only for a root the run has not recorded yet or is still answering, shows the working status while it does, and `stop` in that thread cancels it instead of stopping the channel's run.

- A thread opened on one of mikan's own answers in a channel, including a recurring reminder's answer, now starts with that answer's text in context. Before, the model saw only the thread's replies.

- `stop` now ends with "Stopped." when the recurring reminder it interrupts fails as its command is killed. Before, the message stayed at "Stopping…". A reminder stopped by a person is no longer logged as failed work, and a top-level `stop` waits for every run it stopped.

- A reply to a reminder no longer shows two signatures when the model ends its last line with its own `_Triggered by [event: …]_` under a shorter event name.

### Changed

- The [upgrade guide](src/content/docs/upgrade-2.0.0.md) now says that a question sent while mikan is stopped is not run after it starts, so people need to mention it again, and that the first start of 2.0 does not record what was said during the outage.

- In a channel, a request to clone, push or open a pull request that needs someone's own GitHub access now gets a short explanation that the channel's computer is shared, with a sentence to paste into a DM, instead of commands to run by hand. Public repositories are still handled in the channel.

### Known limitations

- A thread opened in a DM on an answer that is still being written starts without that answer and the earlier conversation. Wait for the answer to finish.
- After a restart, an unfinished channel message stays as it was; the full answer is posted as a new message below it.
- Mentions sent while mikan was down are recorded but not answered. Mention it again.
- Every start reads recent Slack history again. In a workspace with hundreds of conversations this can take hours in the background; live messages are still answered.
- In a DM, a repository that GitHub refuses can show a generic 502 error. Reconnecting does not help when the GitHub App is not installed on that repository.
- Channels cannot clone or push private repositories.
- OpenConnector features need the fork, tested at [`18df4266`](https://github.com/geminixiang/open-connector/commit/18df426613ce2d8475735f8d1536643450704e17). The remaining limitations listed under beta.8 and beta.9 still apply, except Slack stream expiry: replies longer than Slack's ten-minute stream now finish correctly on live Slack (#157).

## [2.0.0-beta.9]

Prerelease for testing only. Do not deploy to production.

From beta.6 or later, stop the daemon, back up state and workspace together, then install this version. From beta.5, follow the cutover steps under beta.6 first. To go back, stop the daemon, restore the matching backup and reinstall the version that wrote it.

### Added

- Optionally let a Slack channel query Metabase through OpenConnector with a Metabase API key of its own. `slack.metabase` in the host `settings.json` binds one workspace and channel to one connection and gives live member turns `team_metabase_read`, limited to nine fixed read tools, and, only with `sql: true`, `team_metabase_sql`. SQL runs as written: it is read-only only if the database account behind Metabase is. A recurring reminder gets these tools only when the operator lists its file name and definition hash, and loses them the moment its text, schedule or time zone changes. `mikan office schedules` prints each recurring reminder with that hash. A connection bound to two channels is refused. Needs an OpenConnector build with the `metabase.call_read_tool` and `metabase.execute_sql` actions. See [setup and limitations](docs/testing/team-metabase.md) and [ADR 0053](docs/adr/0053-team-metabase-reads.md).

### Known limitations

- Channel Metabase access is tested with simulated Slack and a simulated Metabase server only. A run that read Metabase data can send it out through the sandbox's network access; scope each channel's key to what its whole audience may see.
- `/pi-login` cannot link a personal Metabase API key, so reminders in a DM cannot read Metabase.
- OpenConnector features need the fork, tested at [`18df4266`](https://github.com/geminixiang/open-connector/commit/18df426613ce2d8475735f8d1536643450704e17). The other limitations listed under beta.8 still apply, except that approved recurring reminders can now read Metabase.

## [2.0.0-beta.8]

Prerelease for testing only. Do not deploy to production.

From beta.6 or beta.7, stop the daemon, back up state and workspace together, then install this version. From beta.5, follow the cutover steps under beta.6 first. To go back, stop the daemon, restore the matching backup and reinstall the version that wrote it.

### Added

- In a Slack DM, the agent can ask the owner to approve one `npm ci` or `uv sync --locked` that reads private packages from a Google Artifact Registry repository. The install runs in a separate disposable container; the Google credential stays in OpenConnector and never enters it. It runs with install scripts and source builds off, and only into a directory that has no `node_modules` or `.venv` yet. It needs the download-capable OpenConnector fork; pnpm and pip are not supported. See [ADR 0052](docs/adr/0052-approved-private-install.md).

### Changed

- Each run of a recurring reminder starts in its own session, as in 1.8: it sees its task, not the conversation's history, and no longer waits behind or delays people's turns. The answer still goes to the conversation; ask about it later and the `history` tool finds it. `stop` at the top level also stops running recurring reminders. One-time and personal reminders keep using the main session. See [ADR 0051](https://github.com/geminixiang/mikan/blob/2.0.0-beta.8/docs/adr/0051-scheduled-run-sessions.md).

### Fixed

- A failure while a chat platform connects no longer leaves a recurring reminder skipping every later run.

- Startup warns once for each reminder file it skips because of unsafe permissions, ownership or links, naming the path and mode.

### Known limitations

- Approved private installs are tested with simulated Slack, Google and Artifact Registry on Docker for arm64 only. The first install into a missing `node_modules` or `.venv` is supported; updating an existing one is not.
- The host checks `package-lock.json` sources before asking for approval but does not parse `uv.lock`.
- Mikan does not block sandbox access to private networks or cloud metadata addresses. Block them with the host firewall.
- MCP servers with credentials in `settings.json` stay disconnected, and, as in earlier betas, no reminder run connects to installation MCP servers. Move reports that need such data to a host job before upgrading.
- Personal `git`, `gh` and private installs need an OpenConnector fork, tested at [`7b5a2b11`](https://github.com/geminixiang/open-connector/commit/7b5a2b11d42fc9cab9766a8643e20a0c2853465a).
- Slack stream expiry is tested against a simulated Slack only (#157). Live Discord, live Telegram and two linked GitHub owners are untested.

## [2.0.0-beta.7]

Prerelease for testing only. Do not deploy to production.

From beta.6, back up state and workspace together, stop the daemon and install this version. From beta.5, follow the cutover steps under beta.6 first.

### Fixed

- Parallel `git clone` and large fetches in a personal DM no longer end early with `expected 'packfile'` when Node collects memory while a reply is starting.

- Refuse migrated 1.8 state when the workspace exists but holds none of its registered conversation directories. Before, an empty or unrelated directory was accepted, recorded the chat cutover as done and ran due reminders there.

- A recurring reminder no longer queues one run for every tick while its chat platform is not connected. One run waits and starts when the platform connects.

- A Slack DM reply no longer stays unfinished after Slack leaves a stream stop unconfirmed. On the next retry or restart Mikan asks Slack again and edits the same message once Slack confirms that the stream stopped or had already ended; it posts no second copy.

- A Slack thread reply keeps its final answer when Slack does not confirm that the stream stopped: Mikan asks again before the next update instead of treating the stream as closed. A first text too long for one stream is posted as one message instead of a stream beside a second copy.

- A final answer is written once in the form the platform shows. Slack no longer rewrites a reply with bold currency after CJK text a second time or replaces the first part of a split long answer with a truncated copy, and Discord no longer shows a table as raw Markdown before laying it out.

### Known limitations

- Personal `git` and `gh` need an OpenConnector fork, tested at [`7b5a2b11`](https://github.com/geminixiang/open-connector/commit/7b5a2b11d42fc9cab9766a8643e20a0c2853465a); stock OpenConnector does not provide Git over HTTPS.
- Schedules run in the conversation's main session, so frequent schedules add to its context and token use. Version 1.8 ran each one separately.
- MCP servers with credentials in `settings.json`, such as an API key header, stay disconnected. Schedules and channels that depend on them stop getting that data.
- Installing private Artifact Registry packages in a conversation is not available.
- Slack stream expiry and unconfirmed stops are tested against a simulated Slack only (#157). Live Discord, live Telegram and two linked GitHub owners are untested.

## [2.0.0-beta.6]

Prerelease for testing only. Do not deploy to production.

**Upgrading from beta.5 is a manual cutover.** Stop the daemon, back up state and workspace together, run the new `mikan office preflight` on a copy, then follow the [host history cutover](src/content/docs/upgrade-2.0.0.md#host-history-cutover). Startup refuses old chat logs left in the workspace. Check saved scripts, skills and schedules for `/workspace/public/`, `/workspace/skills/`, `/workspace/MEMORY.md` and `gws`. To go back, restore the matching backup; do not open upgraded data with beta.5. Upgrade and rollback have been rehearsed with synthetic data only.

### Added

- Optionally authorize a Slack channel to read README files and open PR and issue summaries from exact repositories using a read-only GitHub App through OpenConnector. See [setup and limitations](docs/testing/team-github.md).

- Slack DM owners can confirm or cancel a proactive GitHub login. A login-only turn can continue the original request once without asking the user to repeat it. See [ADR 0044](docs/adr/0044-github-login-continuation.md).

- After linking GitHub in a DM (`/pi-login github` on Slack, `/login github` elsewhere), `git` and `gh` work in that person's DM, including DMs from earlier versions. The token stays on the host. Commits use the person's GitHub identity. This needs an OpenConnector build with Git over HTTPS. See [ADR 0043](docs/adr/0043-login-gives-git-in-dm.md).

- Protect the 2.x office, host history and guest path conventions with regression tests and a recorded migration and rollback requirement for changes to the baseline.

- `mikan office preflight <workspace>` reports 1.8 chat and sandbox path hazards offline, including linked Git checkouts. It does not run Git, change files or certify an upgrade.

- `mikan office sessions [office-key]` lists session metadata and actual fork points without opening the live database in Pi. The operator command requires temporary space for a private copy of each database in turn.

- `mikan office storage` lists registered offices by host history size, including SQLite sidecars. It reports unavailable offices separately and never opens a session database.

### Fixed

- Slack replaces a finished stream with the final rendering whenever the two differ, including legacy links, replies with more than 50 headings and very long replies.

- Git requests keep their original method and path while awaiting authorization. Repository renames cannot switch Git operations.

- Slack preserves legacy link examples in code and table data containing plus signs. Long replies with underlined headings now use the same fallback as other headings.

- Improve Discord table alignment for combined characters and emoji. Avoid broken characters in Slack previews and continuations, and keep joined emoji intact in truncated Telegram button labels.

- `web_fetch` chooses HTML conversion by media type, not parameter text. OpenConnector reads single-event replies with standard SSE line endings.

- Slack DM long replies now split near newlines and preserve UTF-16 surrogate pairs across message parts and Markdown blocks.

- Finish a Slack DM reply when Slack reports that the stream has already ended. Update the original message and keep long continuations in the same thread.

- Recognize both OpenConnector Git route formats in personal DMs. Request the separate Git push grant only for push discovery and transfer on the provider route. Accept repository names up to 100 characters.

- Slack no longer sends a second generic restart response for interrupted DMs already managed by the private turn journal.

- Slack startup reconciles acknowledged channel streams left open by an interrupted daemon. This does not replay the interrupted command.

- A Slack conversation keeps its computer and installed software between turns when the workspace has active public channels. Before, every turn replaced it.

- Office commands now read registries up to the same 16 MiB limit the daemon writes, and finish writing large reports before exiting when output is piped.

- Refuse a missing workspace or a fresh installation’s marked workspace when starting with migrated 1.8 state. Check the original paths rather than creating an empty replacement.

- On restart, a DM with an attachment no longer resumes Agent work when a prior action is still unconfirmed. Check the affected service before repeating the action.

- When reopening beta.5 work, do not continue a personal action whose old receipt is still claimed or whose result is explicitly unknown. Ask the original DM to check the service instead, including for file requests.

### Security

- Reject Slack DM owner-button clicks whose thread differs from the original proposal, without consuming the valid approval.

- Require an issuer-verified email and stable subject for `google_cloud` confirmation. Older Cloud bindings cannot authorize downloads. No guest integration is enabled.

- Reserve `google_cloud` for future scoped access: exclude it from owner MCP grants and block `google_cloud.*` execution-token actions without affecting other services.

- Show a private reconnect command when a personal MCP action in a Slack DM confirms that the account needs a new login.

- Show targeted reconnect commands in verified DM login listings only for the owner's confirmed, locally configured OpenConnector connections marked `reauth_required`.

- Revalidate DM-confirmed personal OAuth bindings by ID, scope, status, alias, and principal before issuing or using owner MCP grants.

- The unreleased cross-platform linking preview has been retired. Active links require unlinking on the previous build before upgrade. Old linked work is not resumed or delivered into an ordinary office.

### Changed

- Removed the duplicate Slack app manifest example. Use `mikan onboard` to create an app. Existing installations need no changes.

- The managed image no longer includes `gws`. [Google Workspace and Sentry](docs/adr/0047-personal-workspace-and-sentry.md) require personal OpenConnector sign-in and confirmation in a DM. `gcloud` and host Sentry telemetry are unchanged.

- Conversations no longer read other public channels' working files, and the admin switch that hid them is gone. Attach a file to share it. Before upgrading, look for `/workspace/public/` in saved scripts, skills and schedules. See [ADR 0042](docs/adr/0042-no-cross-office-files.md).

- Every managed conversation now starts in its own `/workspace`. Shared memory and skills move to read-only mounts under `/shared`. [Check saved sandbox paths](src/content/docs/upgrade-2.0.0.md#check-saved-sandbox-paths): `/workspace/skills/` and `/workspace/MEMORY.md` now refer to local files. Host directories have not moved.

- Chat logs now live beside the host's session databases. Before first startup, follow the [host history cutover](src/content/docs/upgrade-2.0.0.md#host-history-cutover). Use `history` in the current conversation; other channels’ raw chat logs are no longer shared. Project files named `log.jsonl` below the office root are unaffected.

- Keep one main session per conversation, including Telegram group top-level messages. Threads share the office computer and keep their own conversation context.
- Retire `/new` and `/pi-new`. Pi Durable handles compaction; `/compact` remains available. Initial and incremental imports no longer drop eligible messages after 14 days or 200 messages. Previous reset boundaries still apply.

- Reject the retired `mikan migrate` command instead of starting a daemon in the wrong directory. Use `./migrate` for a literal workspace name.

- In the 2.0 beta, unlink a service in your DM with `/pi-login forget <service>` on Slack or `/login forget <service>` on Discord and Telegram. Mikan revokes its access, not the account connection in your team’s OpenConnector. Ask the operator if you want that connection removed too.

### Known limitations

- Personal `git` and `gh` need an OpenConnector fork, tested at [`7b5a2b11`](https://github.com/geminixiang/open-connector/commit/7b5a2b11d42fc9cab9766a8643e20a0c2853465a); stock OpenConnector does not provide Git over HTTPS. One earlier test run completed only three of four parallel clones; the cause is unknown.
- Installing private Artifact Registry packages in a conversation is not available.
- Slack streams that expire after about five minutes are handled in simulation but not yet observed on live Slack (#157).
- This build has not been tested on live Discord or Telegram, or with two linked GitHub owners.
- Saved schedules that rely on `gws`, `sentry-cli` or a shared GitHub login need review before upgrading.

## [2.0.0-beta.5]

Prerelease for testing only. Do not deploy to production.

### Added

- Give operators a read-only `mikan doctor`, actionable issuer refusal messages, shipped recovery guides, and a PM2 launcher pipe (#107, #113).
- Offer the first public tool: Hacker News top-story IDs in DMs and channels without a personal connection (#97).

### Fixed

- Send a maintenance notice to the original destination when sandbox provisioning is refused (#115, #116). Pin the first helper connection to the verified container ID.
- Harden personal reads with deadlines and cancellation. Reject conflicting statuses and redact secrets from filenames.

### Known limitations

- No new personal catalog reads are enabled pending the owner's actor-continuity decision. New API-key enrollment remains refused.
- Sandbox `git push` still requires a patched OpenConnector with Git smart HTTP.
- Team identity, company MCP integration, and confirmed writes are not included.

## [2.0.0-beta.4]

Overnight testing only. Do not deploy this prerelease to production.

### Fixed

Review-accepted changes since beta.3:

- Process Slack file shares in channels and threads without treating file captions as commands (#105).
- Allocate per-office `/28` sandbox bridges to avoid exhausting Docker's address pool. Upgrading from 1.8 requires offline reconciliation of existing sandbox resources (#103).
- Report a personal account as ready only when the exact approved action is available. Fail closed after a prolonged issuer outage or when new API-key enrollment cannot be safely reconciled.
- Honor cancellation and deadlines for personal actions. Redact secrets from filenames.

### Known limitations

- No new catalog reads are enabled pending the actor-continuity decision. New API-key enrollment remains refused.
- Sandbox `git push` still requires a patched OpenConnector with Git smart HTTP. Stock OpenConnector does not support it.
- Public tools and team identity are not included. Operator diagnostics are pending (#107).

## [2.0.0-beta.3]

Overnight testing only. Do not deploy this prerelease to production.

### Added

- Add Traditional Chinese help for personal workspaces, account setup, and recovery.

### Fixed

- Recover admitted DM work and attachment delivery on the original route. Report unconfirmed file delivery and personal actions without repeating an uncertain write.
- Require the owner to confirm the provider account in the original DM after browser authorization. Direct channel login requests to the private DM flow.

### Known limitations

- The private receipt, attachment, and recovery work is review-accepted for overnight testing. Slice 2 still has a readiness fix pending; enrollment is not signed off as a whole. New API-key enrollment is temporarily refused.
- §7 sandbox `git` and `gh` testing requires a patched OpenConnector (OC) with Git smart HTTP and a configured egress setup. Stock OC does not support `git push`. This is not a claim of end-to-end production support.
- Public tools, team identity, and the full action catalog are not included. Only the limited demo catalog ships.

## [2.0.0-beta.2]

The beta still ships a limited personal action catalog. Sandbox `git` and `gh` do not have linked credentials.

### Fixed

- Open Slack `/pi-desktop` even when the current turn uses public workspace snapshots. The desktop uses only the admitted office's mounts, not the turn's temporary snapshots.
- Notify users when a turn cannot start. Suggest `/pi-model` when the selected model is unavailable; otherwise send a generic notice. Retry failed notices only in the original destination, without exposing raw setup or transport errors in chat.
- Keep Discord replies and retries in the admitted channel or thread. An unavailable thread no longer causes a reply to fall back to its parent channel.

### Security

- Recheck the desktop link's bearer at WebSocket upgrade before connecting upstream. Reject expired links even if the desktop finished starting after expiry.

## [2.0.0-beta.1]

This prerelease ships a demo-level personal action catalog, not the full OpenConnector catalog. Team identity is not included.

### Beta notes

- This beta is for testing fresh installs and upgrades from 1.8. If you tried a 2.0 beta, re-link your accounts in your DM.

### Breaking changes

- Remove all pre-2.0 state migrations. Run `mikan migrate` on 1.8.x against the state and workspace you will use in 2.0. Startup refuses incomplete migration records. Follow the [manual upgrade guide](src/content/docs/upgrade-2.0.0.md) before starting 2.0.
- Move personal account access into the owner’s DM. Link an account through OpenConnector; channels do not get personal credentials. Linked tokens are not passed into sandbox environment variables or files. Git and `gh` credentials inside the sandbox are not available in 2.0.0: the GitHub egress broker is pending. Linking through OpenConnector does not authenticate either CLI.
- Replace legacy credential markers with installation-signed grants bound to platform, installation, user, and DM. Old grants are not imported; users must run `/login` again in their DMs. Old shared profiles and ad-hoc environment keys are not loaded.
- Limit the web admin portal to the issuing DM. Edit installation-wide settings, skills, models, and MCP servers on the host.
- Connect only credential-free operator MCP servers from installation settings. Entries carrying credentials stay stored but disconnected. Old per-conversation MCP entries stay disconnected even when credential-free. Use OpenConnector for per-person access.
- Do not use 1.8 Slack receipts to resume in-flight Slack work. Slack history backfill still populates the chat log.

### Added

- Admit native Slack and Discord slash commands for verified DM owners. In a channel, Slack `/pi-login` and Discord `/login` reply privately with instructions to use a DM, without starting work.
- Allow verified owner buttons to start work in the existing DM. Accept each button once and only for the original owner, confirmed message, and action before it expires.

### Changed

- Keep registered DM jobs and schedules tied to the DM that created them. Channel jobs run without personal credentials. Verify job completion through the container engine rather than guest-written status files.
- Share eligible public workspaces as read-only snapshots taken when work starts. Later updates are visible only to new work.
- Say when personal accounts are unavailable in `/login`. After enrollment, confirm the provider account in the DM if the provider reports its identity.

### Security

- Prevent app-attributed Slack DMs from starting personal turns, including messages posted with `chat.postMessage` using a user token when Slack marks them as app-posted. Keep native Slack slash-command replay claims across restarts.
- Close a 1.8 privilege gap: any DM admin link could change global skills. A DM admin link can no longer change installation-wide settings.
- Reject group- or other-writable state and workspace roots, and untrusted ancestors. Startup errors name the offending path.
- Keep session and desktop command replies out of Office history. Redact registered link tokens on new Office log writes, including history backfill, without rewriting earlier logs.
- Verify the mounted OCI helper on each connection. Managed containers use a read-only host mount for the packaged helper; the connection secret is passed via standard input, not as a command argument.
- Quarantine earlier personal grants if the private signing key is missing, then generate a new key so users can link again.

## [1.8.0] - 2026-12-05

Back up `~/.mikan` and stop the daemon and every office sandbox, then run `mikan migrate`: it repairs
fragmented office chat logs and moves Slack auto-reply markers into conversation settings. mikan
does not start while a step is pending.

### Added

- `mikan migrate` repairs old office chat logs in place, retaining a private original in each office State dir. Stop the daemon and office sandboxes first; use `--dry-run` for counts.
- On Linux, mikan logs at startup how many conversation directories another user owns, with the
  first five paths and the `chown` that fixes them. The sandbox cannot write such a directory, so
  every tool call there fails. After the upgrade to 1.6.0, the first sign was a failed tool call.

### Changed

- Slack messages, button taps, and messages read from history take one input path that records a
  receipt per message in the office State dir (`receipts.jsonl`). A message Slack delivers twice is
  answered once, also after a restart; a message delivered late is answered however old it is;
  Slack is acknowledged before the auto-reply judgement. Before, a message redelivered after a
  restart was logged and never answered, and a redelivered button tap ran twice.
- After a restart mikan answers the newest mention or direct message of the last hour in each
  channel or thread that arrived while it was not running, and a mention that was still waiting
  behind a run when it stopped. Older ones are recorded only. Startup also reads the replies of
  threads active in the last day.
- When mikan is invited to a Slack channel, it also reads the replies of earlier threads, for at
  most the 200 newest threads, after the top-level messages and without holding messages sent
  meanwhile. In the first channel that asked for history, 86% of the messages were thread replies.
- The system prompt says how to find a public channel's log: a channel's office directory under
  `/workspace/public/` contains its lowercased channel ID, and its `log.jsonl` holds the channel's
  messages and thread replies. Asked in a direct message to summarize a public channel, the model
  read that log in 6 of 6 runs, against 0 of 6 before, when it looked for a Slack connection instead.
- Images that any tool returns, such as an MCP tool's screenshot or an `image()` in a code-mode
  script, are fitted to the model's image limits (2000x2000 pixels and 4.5 MB by default) before the
  model sees them, with pi-durable's `fit-images` extension. Only `read` did this before; a
  4000x3000 MCP screenshot reached the model as a 5.5 MB PNG and now arrives as a 0.5 MB JPEG.

### Removed

- The `exposure: "deferred"` setting of an MCP server, which declared its tools to the model through
  `tool_search`. No production deployment used it, and code mode already reaches every MCP tool: its
  prompt section lists each server and declares tools within a token budget, and scripts find the
  rest with `searchTools()`. A settings file that still sets `exposure` gets the startup warning for
  settings mikan ignores, and the server's tools are reached from code mode.
- The `mcp_servers` prompt section. Pi's code-mode section already names each server once, with the
  first line of its description or instructions, so every server was described twice.

### Security

- Host decisions no longer read files the office sandbox can write. Whether `slack_blockkit` may
  replace a message, a Slack conversation's auto-reply mode, the user of a run continued after a
  restart, and whether GitHub answers without a mention were read from the office directory, which
  is mounted read-write into the sandbox, so the agent could change them. They now read host-only
  state in the office State dir, the conversation `settings.json`, and the session.
- Slack auto-reply is now `slack.autoReply` (`"on"` or `"jev"`) in a conversation's `settings.json`,
  read only there; in the global file it is ignored with the startup warning. `mikan migrate`
  moves each conversation's `auto-reply` or `auto-reply.jev` marker into it and removes the marker.
  It cannot tell a marker `/pi-auto-reply` wrote from one an agent created, so run it with
  `--dry-run` first to list the conversations it turns on.
- A Block Kit message posted before this version can no longer be replaced by `slack_blockkit`; its
  buttons still work.

### Fixed

- Inviting mikan to a Slack channel could record none of the earlier messages: a message posted
  just before the invite can arrive as a live event before the join and be logged first, and the
  join read started after the newest logged message. The join read now reads the newest messages
  before the join regardless of the log and skips those already logged.
- A Slack thread parent recorded by backfill was treated as a message inside its own thread, so it
  stayed out of the channel's session: Slack's history gives a parent a `thread_ts` equal to its own
  `ts`, and backfill copied it. Backfill now records a parent as top-level, and reading the log treats
  such records written earlier the same way.
- A one-shot event scheduled more than 24.8 days ahead fired as soon as it was created: the
  scheduler passed its delay to `setTimeout`, which Node treats as 1 ms above 2^31 - 1 ms. Such an
  event now waits in steps of at most that length.

## [1.7.0] - 2026-12-04

Back up the state directory (`~/.mikan`) before upgrading: once this version opens it, 1.6.0 cannot.
Every conversation directory in the workspace must be owned by the user mikan runs as. Since 1.6.0
the sandbox's root has no capabilities and cannot write a directory another user owns; such an office
fails every tool call with "The sandbox cannot write /workspace/<office>".

### Changed

- Upgraded Pi to 1.8.0, all Pi packages pinned to that exact version. Pi migrates each office's
  `sessions.db` to its storage schema version 3 on first open, so a state directory opened by this
  version cannot be opened by 1.6.0; back up `~/.mikan` first. A migration rehearsal on a copy
  preserved row counts. Each MCP server's tools are now one code-mode namespace of their own.

## [1.6.0] - 2026-12-04

Upgrading from 1.5.x also takes the changes of 1.6.0-beta.0 below, including its breaking changes.
Back up the state directory (`~/.mikan`) before upgrading: Pi migrates its storage on first start,
and an earlier version cannot open it afterwards. Start the daemon with `--sandbox=oci`, the new
default, if it ran `host` or `container:<name>`.

### Added

- mikan reads a Slack channel's earlier messages when it is invited (ADR 0035): up to 3,000
  top-level messages from before the join, with their files, go into `log.jsonl`, and a message
  sent meanwhile waits for them. The model sees them like any synced chat: the session starts with
  the last 14 days, and `history` searches all of them. Thread replies under earlier messages are
  not read, and a channel mikan joined while it was not running is not read.
- Suggested replies on Slack (ADR 0034): a reply that hands the person something to use or choose
  from ends with up to two buttons holding what they would most likely send next. A tap sends that
  line as the tapping person's message and replaces the buttons with who tapped which line. The model writes them as lines
  starting with `↳` at the end of its reply; mikan takes those lines off the final reply on every
  platform, and `log.jsonl` records the reply without them, with the lines in a `suggestions`
  field on Slack. The Slack system prompt gains a section for this; other platforms' prompts are
  unchanged.
- The `bash_background` tool (ADR 0033): the model starts a long shell command and gets a job ID at
  once, and when the command exits a message with its exit code and the path of its log arrives in
  the same conversation for the agent to answer. It works on Slack, Telegram, Discord, and
  GitHub. A job is killed after 2 hours, keeps its sandbox from being stopped for idleness while it
  runs, and survives a restart of mikan, `stop`, and `/new`. Its files are in `.jobs/<id>/` in the
  conversation's workspace directory, and its record is `jobs.json` in the conversation's state
  directory.
- The `subagent` tool is back in a minimal form (ADR 0031): the model hands one task to a subagent
  and gets its answer. A subagent has `read`, `bash`, `edit`, and `write`, cannot delegate, and at
  most four run at once in a conversation's office. Profiles, `<workspace>/agents/`, task graphs,
  per-call budgets, and the progress dashboard are not restored. 1.6.0-beta.0 removed the tool.

### Changed

- Tools start in the conversation's directory (`/workspace/<office key>`) instead of `/workspace`:
  `bash` runs there and a relative path in `read`, `write`, `edit`, and `attach` resolves there.
  The model is given an attachment as `attachments/<file>`. It used to copy the full path with the
  office key and sometimes mistyped it. Absolute paths work as before.
- Attachments are listed to the model in `<attachments>` on every platform; the tag used to be
  `<slack_attachments>`.
- `mikan` with no `--sandbox` flag now runs `--sandbox=oci`, mikan's published sandbox image, and
  needs nerdctl, Podman, or Docker. It used to run the agent directly on the machine.
- `mikan migrate` no longer needs `--sandbox`; the flag is accepted and ignored.
- `slack_blockkit` takes the message as Markdown and its buttons or select menu as lists, and no
  longer takes Block Kit JSON. It refuses a message with nothing to click: a normal reply renders
  the same Markdown, tables included. Buttons on messages posted earlier keep working. Custom
  layouts built from raw blocks are no longer possible. The conversion of ordinary replies to
  Block Kit is unchanged.
- The system prompt tells the model that only files under the workspace persist and that installed
  packages are discarded when the sandbox image is updated. It used to say that changes in the
  container persist across sessions, which stopped being true when mikan began replacing containers
  on an image update.

### Fixed

- Slack startup backfill read nothing for a channel when a message arrived and was logged before
  it ran; it now starts from the newest message logged before startup.
- On Linux, an unprivileged user running mikan with rootful Docker or nerdctl got a sandbox that
  could not enter its office: every file read and write failed with `EACCES`. mikan now checks the
  mounts of a container it creates and reports the cause and the two fixes: run mikan as root, or
  use a rootless engine such as Podman.

### Removed

- `sentry-cli` from the sandbox image. Its installer now ships Sentry CLI v4, which renames the
  command and writes into `/root`, so the 1.6.0 image failed to build. The Sentry vault preset still
  stores `SENTRY_AUTH_TOKEN` and `/root/.sentryclirc`; run the CLI with `npx @sentry/cli`.
- Slack task threads (ADR 0032): the `start_task` and `task_status` tools, the canned replies to
  "is it done?", and steering a running turn with a follow-up message. The model does long work in
  the conversation where it was asked, and a message sent meanwhile is answered after it; before,
  the work moved to a new thread and the conversation kept answering. Existing task threads become
  ordinary threads: a reply there is answered as in any thread, and a run that finishes there no
  longer mentions the requester or writes its answer into the requester's conversation. For work
  that should not hold the conversation, the model can schedule it with the `event` tool or
  background a command with the shell; nothing tells it when a backgrounded command ends.
- The `host` and `container:<name>` sandboxes. `--sandbox=host` and `--sandbox=container:<name>`
  stop mikan at startup with an error that names `oci`. Every office runs in a container mikan
  manages, which is the only sandbox that enforced office visibility and mounted vault files. A
  daemon started with `--sandbox=oci` or `--sandbox=oci:<image>` runs as before. To move a `host` or
  `container:` deployment, start it with `--sandbox=oci`; credentials its people saved are left
  under `~/.mikan/vaults` and are not read, so they sign in again with `/login`.
- The migration `0002-actor-vaults`, which renamed the vaults of `host` and `container:` daemons.
  Nothing reads those vaults now.
- The Slack assistant pane: the greeting, the suggested prompts, and the conversation titles mikan
  set for an app with Slack's agent surface, and the example manifest
  `deploy/examples/slack-agent-manifest.json`. Mentions, DMs, threads, and the "mikan is working"
  status are unchanged. mikan's manifest no longer subscribes to `app_home_opened`; an app synced
  from a configuration token drops it on the next start, and an app configured by hand can drop it
  and the `assistant_thread_*` and `app_context_changed` events, which mikan now only acknowledges.
- The `/sandbox` command (`/pi-sandbox` on Slack) and the `sandbox.boost` setting it applied. The
  agent's `sandbox` tool still shows and raises a conversation's limits, and the admin portal still
  narrows a public channel to a private office, which `/pi-sandbox visibility` also did. Every
  `settings.json` that `mikan onboard` wrote has `sandbox.boost`: mikan ignores it, keeps it in the
  file, and names it in a warning at each start until you delete it. An app synced from a
  configuration token loses the slash command on the next start; on an app configured by hand,
  remove `/pi-sandbox`, which now does nothing.
- The package interface. `import "@geminixiang/mikan"` now fails with
  `ERR_PACKAGE_PATH_NOT_EXPORTED`, the package ships no type declarations, and the example in
  `deploy/examples/embedder` is gone. The package is the `mikan` CLI; a program that embedded the
  runtime stays on 1.6.0-beta.0 or runs the daemon instead. Nothing changes for an installed daemon.
- For embedders, before the interface itself went: `SandboxResourceController.boost`, `getDefaultLimits`, and `getBoostLimits`,
  `SandboxLimitStatus.boosted`, `DockerContainerManagerOptions.boostLimits`,
  `SandboxSettings.boost`, `ConversationRuntimeOptions.resourceController`, and
  `SlackWebApi.assistant`.

## [1.6.0-beta.0] - 2026-11-11

This minor release has breaking changes, listed under Changed and Removed. Back up the state
directory (`~/.mikan`) before upgrading: once this version opens it, an earlier version cannot.

### Added

- In a Slack channel, the model can hand long work to a background task, as it already could in a
  direct message: mikan acknowledges at the top level and works in that message's thread, and other
  mentions in the channel are answered meanwhile. A mention in the task thread asks for status or,
  from the requester, steers the task.
- `read` resizes and converts images it could not return before: those over 2000x2000 pixels or
  4.5 MB, and formats such as BMP.

### Changed

- Upgraded Pi to 1.5.2, with all Pi packages pinned to that exact version. Pi migrates the state
  directory's storage on first start, which is what makes the upgrade one-way. A crash now loses up
  to one second of streamed text instead of 100 ms, and a task cut off five times in a row ends with
  a failure instead of staying busy.
- The model browses with the `agent-browser` CLI through `bash`. The `jev_browser` tool is removed,
  and with it the desktop page's "Take control" and hand-back; the desktop still shows the sandbox.
- Each firing of a scheduled event on Telegram and Discord runs in a new session, as on Slack.
  Before, a periodic event carried every earlier run in its context.
- Codemode and `tool_search` are Pi's. A script survives a restart without rerunning the calls it
  finished, and `bash` resolves to `{ output, exitCode }` inside a script.
- Model spend by the `jev` tool counts toward session usage and budgets.

### Removed

- The `subagent` tool, its profiles in `<workspace>/agents/*.md`, and its progress dashboard
  (ADR 0028). A conversation does the work itself; Slack keeps background tasks for long work.
- Memory capture, which rewrote `MEMORY.md` after a run (ADR 0029). The agent updates `MEMORY.md`
  itself during a run. Lines captured earlier stay as they are.
- The tool loop guard, which appended a notice after repeated identical tool calls.
- For embedders: `ConversationRuntimeOptions.memoryCapture`, `CreateRunnerOptions.desktop`,
  `ConversationResponder.respondToolResult`, and the `ChatToolResult` type. Delete the option or
  method where you pass it.

### Fixed

- `/pi-login` typed as a slash command in a Slack channel opened a link to the channel's shared
  vault while calling it "your vault". It now refuses and asks for a direct message, as documented.
- A run that produced messages faster than the platform could show them lost some of them.
- After a restart, a tool call that was running is shown again with its arguments.
- Requests to OpenRouter no longer name Pi as the calling app.

## [1.5.2] - 2026-11-11

### Fixed

- A clean install of 1.5.1 failed to start, because its Pi packages were declared as version ranges
  and a later Pi minor release removed exports mikan imports. The Pi packages are now pinned to the
  exact versions 1.5.1 was tested with. Nothing else changes.

## [1.5.1] - 2026-10-14

### Changed

- A Slack reply or task that a restart interrupts now continues after the restart instead of
  stopping with its progress message stuck: mikan posts "Restarted for an update; continuing." and
  pi-durable continues the same turn, telling the model which step was interrupted. A deploy no
  longer waits up to five minutes for Slack runs to finish. Tasks continue the same way, without the
  earlier limit of two automatic resumes. Other platforms keep the five-minute drain.
- A codemode script has no deadline unless it sets `timeout_ms`, as in Pi. Before, mikan stopped
  every script after 60 seconds, which cut off scripts that call slow tools such as
  `jev_browser`'s goal loop. A stuck script now runs until the conversation is stopped, or until
  the run's budget ends it where one is set, as for scheduled events.
- `jev_browser` with only `url` opens the page and returns its final URL and title, for example to
  show it on the office desktop. Before, it refused the call, and models made up a goal that ran the
  slower goal loop.

### Fixed

- `jev_browser` no longer refuses a call because the model filled `handOff` with an empty string,
  as models that fill every optional field do; an empty `handOff` and `frame: "main"` count as not
  given.

## [1.5.0] - 2026-10-13

### Added

- `/pi-desktop` (`/desktop` on other platforms) sends a private 24-hour link to the conversation's
  desktop in the managed `oci` sandbox: watch or use the browser the agent drives, open its tabs,
  DevTools, or a terminal. "Take control" pauses the agent's browser until you hand it back, and the
  agent can hand you a step such as signing in with `jev_browser`'s `handOff`, which posts the step
  with a link and ends its turn. The desktop starts on the first link, stops with the sandbox's idle
  stop, and keeps the sandbox from stopping while someone has it open. It needs the sandbox image of
  this release; an office whose sandbox still runs an older image gets it after the sandbox idles out.
  Register `/pi-desktop` in the Slack app manifest, or let mikan do it (next entry).
- mikan creates and updates its Slack app (ADR 0026). With a Slack app configuration token,
  `mikan onboard` creates the app from mikan's manifest, and every start replaces the app's
  configuration with the manifest of the running release, so new slash commands, scopes, and events
  need no edit in Slack's settings. Store a token for an existing app with `mikan slack token`, and
  set the app's and bot's name and the description with `mikan slack set`. Settings added by hand in Slack are
  removed. When a release adds a scope, mikan DMs the token's owner a reinstall link. Without a
  token nothing changes.

### Changed

- `jev_browser` closes only tabs it opened when it passes its three-tab limit, so tabs a person
  opened stay open.
- The sandbox image adds `sway`, `wayvnc`, and `foot` (about 1 MB) and the `mikan-desktop` script.
- Upgraded Pi to 1.2.0. Pi 1.2 removed an export mikan 1.4.0 imports, so a fresh install of 1.4.0
  now fails to start; this release works with it. A nonzero `bash` exit is now an error result that
  carries the output and the exit code, instead of a thrown error.

### Removed

- The Slack App Home tab, which listed running tasks and scheduled jobs with force-stop buttons.
  mikan's Slack manifest turns the tab off; an app synced from a configuration token loses it on
  the next start, and an app configured by hand keeps showing an empty tab until it is turned off in
  Slack's App Home settings. Use the stop command or the Admin portal to stop work.

## [1.4.0] - 2026-10-11

### Added

- `web_fetch` reads a public web page or API from the host so the agent can check versions,
  releases, and dates against the official source instead of answering from memory. HTML is
  returned as Markdown without navigation; long results are bounded like MCP results, with the
  full text saved in the workspace. It needs no key and refuses private, loopback, and link-local
  addresses, including through redirects. It does not go through an HTTP proxy configured for
  the daemon.
- The OCI sandbox runs on nerdctl, Podman, or Docker. mikan uses the first engine whose `info`
  succeeds, in that order, and logs its choice; set `CONTAINER_ENGINE` to pin one.
- `--sandbox=oci` without an image uses `ghcr.io/geminixiang/mikan-sandbox:<mikan version>`, so
  the sandbox image upgrades and rolls back with mikan. At startup mikan pulls the configured
  image in the background; a failed pull logs a warning and offices keep the local image. A
  stopped office's container is replaced when its image changed. After any replacement, the
  previous image is removed once no container uses it; an image that still has another name is
  kept. A running container is never replaced.

### Changed

- `--sandbox=image:<image>` is now `--sandbox=oci:<image>`. `image:` still works, prints a
  deprecation warning, and will be removed in the next major release; existing containers and
  vaults are kept. `mikan onboard` and the PM2 template write `--sandbox=oci`.
- Container tools run through Pi's `pi-env` daemon over one connection per container, instead of
  one engine `exec` per operation: file operations and commands take about 1 ms instead of
  40–180 ms, and commands end as soon as mikan disconnects. String commands run with `bash` when
  the container has it, and oversized command output is saved in the container's temporary
  directory.
- Each office with a running container keeps one `<engine> exec -i` client process on the host,
  the connection to its `pi-env` daemon. Commands left by a version before this one are no longer
  swept at startup; they end when their container stops or is replaced.
- Each container gets the mikan host's time zone. The sandbox image no longer sets
  `TZ=Asia/Taipei` and is about 390 MB smaller: `vim`, `nano`, `less`, `bash-completion`,
  `python3-venv`, `gnupg`, and gcloud's precompiled Python files are gone.
- Existing containers are recreated once on first use after upgrading, because mikan now
  identifies a container's network and image by labels it writes at creation. Workspace and vault
  mounts are kept; packages installed inside the container are not. On a host running more than
  one engine, mikan may pick a different engine and create new containers there; set
  `CONTAINER_ENGINE=docker` to keep Docker.

### Security

- With a vault resolver, a conversation has no execution environment until its first run resolves
  one, so a tool call that arrives earlier fails instead of running on the host.
- Container credentials reach the sandbox through the `pi-env` connection instead of command
  arguments or a host-side env file.

## [1.3.0] - 2026-10-10

### Added

- `/compact [instructions]` (`/pi-compact` in Slack) summarizes a session's older messages with
  pi-durable's compaction to free up context, in DMs and at a channel's top level, and reports the
  context size before and after. Earlier messages stay in the session history. Existing Slack apps
  must add `/pi-compact` to their slash commands; the example manifests include it.
- Codemode `store(key, value)` and `load(key)` keep JSON values across scripts in a conversation,
  as in Pi, instead of only within one script. Values survive a restart, a thread started from a
  run sees the values as of that run, and `/new` clears them. They are kept in a pi-durable
  document of the conversation.

### Changed

- MCP tool results reach the model through pi-mcp's `toLlmContent`, so an image embedded as a
  resource is passed to the model as an image instead of a placeholder line; other resource,
  link, and audio placeholders use pi-mcp's wording.
- `mikan migrate` has a new step, `0013-session-usage`, that records the spend of sessions
  imported from 0.5.3 in pi-durable's usage ledger. Run `mikan migrate` after upgrading; the
  daemon does not start while the step is pending.
- Slack DM tasks are found, and their status and acknowledgement read, from pi-durable's task
  records instead of `log.jsonl`, so `task_status` and the in-thread status reply keep working
  after a restart with a lost or rotated log, and a status reply in a task thread no longer scans
  the log for task roots (0.5 s to 0.14 s with a 50 MB log). Task threads started before 1.1.0 are no longer recognized as
  tasks, and tasks started from 1.1.0 to 1.2.2 list without their acknowledgement.

### Fixed

- The Admin portal's usage views count each session's own spend: a thread started from the run
  that caused it no longer repeats the spend of the conversation it was started from. Session
  totals come from pi-durable's usage ledger, so they now include failed attempts and compaction.
- `/new` in a DM no longer waits for running background tasks or other DM threads, and
  messages sent after it no longer wait with them; it resets its own session as soon as that
  session is idle ([#158](https://github.com/geminixiang/mikan/issues/158)).

## [1.2.2] - 2026-10-09

### Changed

- `jev_browser` writes the text it types or selects with the conversation's chat model, the one
  the office's `settings.json` resolves, instead of `openai/gpt-4o-mini` called directly on
  OpenRouter, so it no longer needs `OPENROUTER_API_KEY` and follows the office's provider.

## [1.2.1] - 2026-10-09

### Added

- Jev uses the first of pi-ai's built-in Jev models whose provider has a key, starting with
  OpenRouter and then TypeSafe, Vercel AI Gateway, Cloudflare Workers AI, and OpenCode, so it
  works with `TYPESAFE_API_KEY` and the other providers Pi lists, not only `OPENROUTER_API_KEY`.
- A `models.json` entry that gives a built-in provider only a `baseUrl` and an `apiKey`, as Pi
  documents for proxies, now also redirects that provider's classifier models and uses that key.
  Jev reads the daemon's `models.json`, so `"typesafe": { "baseUrl": …, "apiKey": … }` sends Jev
  through a System One proxy without an OpenRouter key.

### Removed

- The `jev` setting and the `models.json` classifier models added in 1.2.0 are removed, so
  `models.json` follows Pi's format again. To send Jev through a gateway, use the built-in
  provider override above. `jev_browser` again writes form text with `openai/gpt-4o-mini` on
  OpenRouter, as in 1.1.0, so it still needs `OPENROUTER_API_KEY`.

## [1.2.0] - 2026-10-09

### Added

- Jev can run on any service that speaks TypeSafe's System One protocol, such as an LLM gateway.
  Set `jev` in `settings.json` to a provider and model, and declare that model in `models.json`
  with `"type": "classifier"` and `"api": "typesafe-system-one"`; mikan sends it to
  `<baseUrl>/systemone` with the provider's key. Without the setting Jev stays on OpenRouter.

### Changed

- `jev_browser` writes text for form fields with the conversation's chat model instead of
  `openai/gpt-4o-mini` on OpenRouter, so it no longer needs `OPENROUTER_API_KEY`.
- Jev decisions go through pi-ai's classifier support instead of `@geminixiang/jev`, which is
  removed. The model, `OPENROUTER_API_KEY`, timeout, and retries stay the same; requests go to
  OpenRouter's System One endpoint, a text state is sent as `{ "text": … }`, score answers no
  longer carry per-level probabilities, and cost is the token count at pi-ai's catalog price.
- A periodic event run always posts its answer. The `[SILENT]` reply that deleted the message
  is removed, along with the prompt rules that told the agent to use it or to react with eyes
  instead of reporting nothing new, because a job that kept answering `[SILENT]` could stall for
  days without anyone noticing. An event whose own text still asks for `[SILENT]` now posts that
  text; edit the event to say what it should report instead.

### Fixed

- A DM task resumes after a restart at most twice in a row. Before, a task whose step crashed
  the daemon was resumed on every restart for up to 24 hours, crashing it again each time; now
  the third interruption stops the task and says so once in its thread.
- A scheduled event's reply no longer ends with two signatures. The system prompt told the agent
  that event messages start with an `[EVENT:<file>:…]` prefix, which events stopped carrying in
  May, so the agent signed the reply as `[event: unknown]` and mikan added the real signature.
  An event run is now told its event file in the Event Trigger Mode instructions, and a message
  that starts with a typed `[EVENT:` marker is no longer attributed to an event.

## [1.1.0] - 2026-10-08

### Added

- A DM task survives a restart. A deploy no longer waits up to five minutes for running
  tasks, and a task interrupted by a deploy or crash in the last 24 hours resumes in its
  thread with a notice. A stopped task stays stopped.
- A finished task's answer is written to the DM conversation that started it, so a later
  question in the DM can be answered from the result.

### Changed

- Pi packages are upgraded to 1.1.0. Retryable "server busy" provider errors are retried, the
  first system prompt leads the model context so tool changes keep the prompt cache, and
  each tool result records how long it ran. The container sandbox implements Pi's new file
  reader in one `docker exec` per read, as before.
- Embedders: `ConversationResponder` no longer has `appendResponseDelta` or
  `finishResponse`. `replaceResponse` always receives the whole main message, with
  `{ final: true }` on the final write, and a responder sets `showsPartialAnswer` to receive
  the answer while it is written. A responder that implemented the removed methods stops
  receiving streamed text until it handles `replaceResponse` this way.

### Fixed

- A task run is no longer offered `task_status` and `start_task`, which made one of three
  test tasks report its own status instead of doing the work.
- A reply's message no longer flickers between its text and the tool checklist. Text written
  before a tool call stays under the checklist until the next answer replaces it, the
  message is updated at most once a second, and the final answer is written once instead of
  three times. A Slack thread reply that has to change earlier text stops streaming and is
  edited in place instead of deleted and posted again.
- The `...` that marks a reply still being written is removed when the reply ends, also when
  the final edit is first rejected.
- A signature the model wrote at the end of its last line is replaced, so a reply no longer
  ends with two `Triggered by` lines.
- A reply no longer streams with its first words missing. The first text of an answer, and
  sometimes its last, never reached the chat while it streamed, so the message jumped when
  the final version replaced it, and a Slack thread reply was deleted and posted again.

## [1.0.2] - 2026-10-08

### Changed

- The system prompt lists the folders already in the office's `scratch/` and asks the agent
  to reuse an existing clone, with `git fetch` or `git worktree add`, before cloning again.
  A new thread previously could not tell a repository was already there and cloned another copy.

### Fixed

- A command left running in a container sandbox by a crashed or killed daemon is ended
  when the daemon starts again, so a resumed or repeated run does not race the old copy.

## [1.0.1] - 2026-10-07

### Changed

- `mikan onboard` asks for a sandbox image instead of a sandbox mode: the published
  `mikan-sandbox` image (recommended), `debian:trixie-slim`, or any other image. It writes
  `~/.mikan/ecosystem.config.cjs` with that image and prints the `docker pull` and
  `pm2 start` commands, so the PM2 file no longer has to be downloaded. An existing
  ecosystem file is kept. `host` and `container:<name>` still work through `--sandbox` but
  are no longer offered.
- The README and the quick start and deployment guides, in all four languages, follow the
  onboard flow: install, `mikan onboard`, `docker pull`, and `pm2 start` with the generated
  ecosystem file. The docs site has a new logo, favicon, hero image, and footer.

### Fixed

- Stopping a run, or a command timing out, now ends the command inside the container
  sandbox. Before, only the host `docker exec` client was killed and the command kept
  running in the container. Images without `setsid` keep the old behavior.

## [1.0.0] - 2026-10-06

1.0.0 is the first stable release. It replaces the 0.5.3 runtime, which ran on
`pi-coding-agent`, with mikan's own harness on `pi-durable` and `pi-ai`, and gives every
conversation its own office. The 97 `1.0.0-beta.*` prereleases are summarized here; their
individual notes remain in the [GitHub releases](https://github.com/geminixiang/mikan/releases).

### Upgrading from 0.5.3

`mikan migrate` upgrades a 0.5.3 install in place; it is the only supported upgrade path, and
formats that existed only in 1.0.0 prereleases are not converted. The daemon refuses to start
while migrations are pending and prints the exact command to run. Follow
[Upgrading from 0.5.3](https://mikan.geminixiang.com/deployment/#upgrading-from-053) in the
deployment guide, which lists what migrates, what does not, and what to check afterwards.

### Added

- **Conversation offices.** Each conversation gets its own directory, sandbox runtime, vault,
  settings, sessions, and scheduled events, named by an office key
  (`v1-<platform>-<readable-id>-<hash>`) so two platforms never collide on one raw id. Offices
  are public or private, following the Slack conversation type, and `image:*` sandboxes enforce
  it: a private office sees only itself plus shared knowledge. `mikan office list` prints them.
- **GitHub adapter (experimental).** A regular GitHub account, bound with a fine-grained token and an
  organization webhook, answers mentions, assignments, and review requests; each issue or pull
  request is one conversation. Its settings and conversation layout may change in a minor
  release, and conversations from this version may not carry over.
- **Durable sessions.** Each office keeps its sessions in one SQLite database (`sessions.db`)
  through `pi-durable`. Sessions survive restarts, a channel's top-level session stays current
  until `/new` with Pi compacting old context, and threads keep their own sessions. The agent's
  `history` tool reads the conversation's earlier sessions.
- **MCP servers and codemode.** `mcpServers` in `settings.json` connects MCP servers; the agent
  reaches their tools through Pi's codemode and searches large tool lists on demand.
  OpenConnector can provision a per-conversation MCP token.
- **Subagents.** The agent delegates bounded work, in parallel or as a dependency graph, to
  subagents with role profiles, their own tools, and token, cost, and time budgets.
- **Admin portal and session viewer.** `/admin` opens a 30-minute portal for model, sandbox
  limits, office visibility, reply mode, MCP servers, and skills; `session` opens a read-only view
  of the current session.
- **Memory capture.** After each human-triggered run, durable facts go to the office's
  `MEMORY.md`.
- **Jev.** A small model answers yes/no decisions, such as whether a Slack message addresses the
  bot in `/pi-auto-reply jev` mode, and drives the `jev_browser` tool.
- **Platform rendering.** Slack answers stream into native markdown and table blocks, with the
  `slack_blockkit` tool for interactive messages; Discord uses Components V2; Telegram uses rich
  formatting. Long answers continue in the thread instead of failing.
- **CLI.** `mikan onboard` writes `settings.json` and `mikan.env` from a few questions, `mikan env`
  lists every environment variable and which are set, and `mikan migrate` applies state
  migrations with `--dry-run`.
- **Observability.** Standard OTLP export through the `OTEL_*` variables, alongside Sentry.

### Changed

- Node.js 24.15.0 or newer is required.
- `mikan.env` holds secrets and deployment addresses; `settings.json` holds behavior. The
  Sentry DSN is read only from `SENTRY_DSN`, so a `sentry.dsn` setting is ignored, and the GitHub
  adapter's repositories and trigger rules live under `github` in `settings.json`. At startup the
  daemon logs each environment variable it no longer reads, with what replaces it.
- State lives in `~/.mikan` only: `settings.json`, `mikan.env`, `models.json`, vaults, and the
  host-only per-conversation directories under `conversations/`. Per-conversation settings,
  sessions, and scheduled events moved out of the workspace, where sandboxes could read them.
- The workspace argument is optional and defaults to `~/.mikan/workspace`.
- Inside a sandbox, an office's files are at `/workspace/<office-key>` instead of
  `/workspace/<conversation-id>`. Paths quoted in sessions from before the upgrade point at the
  old location.
- `image:<image>` provisions one managed container and one vault per office, recreated from the
  current image when missing; `/pi-sandbox boost` raises its limits until it stops.
- Vault directories use hashed keys instead of raw user and container names.
- Only `session` and `stop` work without a leading slash; `new`, `model`, and `auto-reply` need
  their slash forms (`/new`, `/pi-new`, …).
- Auto-reply is Slack-only and takes `on`, `off`, or `jev`. A 0.5.3 channel with auto-reply
  rules replies to every top-level message; the rules are ignored.
- The link server for the portal and credential links listens on `127.0.0.1` unless
  configured otherwise.
- The package exports only what an embedder needs: `createConversationRuntime`,
  `createWorkspace`, `createOfficeAddress`, `officeKey`, `createConversationEvent`,
  `createConversationMessage`, `defaultCommandHandlers`, `MikanModels`, and the types they use.
  The `@geminixiang/mikan/harness` and `@geminixiang/mikan/sandbox` entry points are gone.

### Removed

- The `pi-coding-agent` runtime and its extension loading; mikan loads no third-party code into
  its process (ADR 0006). Skills in `skills/` directories remain.
- The `firecracker:*` and `cloudflare:*` sandboxes.
- `--state-dir` and the `STATE_DIR` / `MIKAN_STATE_DIR` variables, and `--download`.
- Auto-reply on Discord and Telegram, and auto-reply rules.
- `SENTRY_ENABLED` (leave `SENTRY_DSN` unset to turn Sentry off) and `HTTP_IDLE_TIMEOUT`
  (outbound HTTP streams time out after five minutes).
- Provider keys in `~/.pi/mikan/auth.json`; put them in `~/.mikan/mikan.env` or `models.json`.

### Fixed

- Slack startup and reconnects no longer hang without a log line when Slack accepts the
  connection and never answers; a socket silent for 30 seconds is dropped and retried, and the
  daemon logs `Slack connection lost; reconnecting` and `Slack reconnected after Ns`.
- Stopping the daemon while it is still connecting to Slack ends in a graceful shutdown.
- When Telegram ends long polling because the token was revoked (401) or another process polls
  the same bot (409), the daemon logs the reason and exits with code 1 for the process manager
  to restart, instead of running on without receiving messages.
- A Slack message whose acknowledgement was lost during a reconnect runs once, not twice.

## [0.5.3] - 2026-06-30

### Added

- Append a session-view link to event-triggered attribution messages.
- Show raw cached token counts and cache-hit rate in usage summaries.

### Changed

- Use a stable, low-noise usage summary layout with token units and fixed cost breakdowns.
- Mark the auto-reply command as deprecated.

### Fixed

- Harden state file writes to avoid readers seeing partial state.
- Reject malformed OAuth configuration during login setup.

### Tests

- Add unit coverage for utility and tool modules.
- Expand Slack end-to-end coverage and make CI Slack artifacts more reliable.

## [0.5.2] - 2026-06-26

### Added

- Show the top 20 pi sessions by token usage in the admin portal, including channel labels and raw input, output, cache read, cache write, total, and cost columns.

## [0.5.1] - 2026-06-26

### Added

- Render markdown as Slack Block Kit.
- Show live tool progress during agent runs.

## [0.5.0] - 2026-06-25

### Added

- Add the Starlight documentation site with localized docs for English, Japanese, Simplified Chinese, and Traditional Chinese.
- Add platform adapter guides for Slack, Discord, and Telegram.
- Add a web agent-events portal for streaming agent events.

### Changed

- Align adapter, runtime, and session naming around conversation terminology for clearer contributor navigation.
- Update project dependencies and bundled pi packages.

### Fixed

- Preserve custom Starlight theme component overrides.
- Keep the docs dev server from restarting when settings cleanup runs.
- Tighten Sentry event sanitization.

## [0.4.8] - 2026-06-22

### Changed

- Update bundled pi packages to the 0.79.9 line.

## [0.4.7] - 2026-06-22

### Fixed

- Apply the recent-days and max-messages history window when syncing existing chat sessions so resuming a session no longer replays unbounded older log history.

### Changed

- Always report a usage summary whenever token usage is available.

### Tests

- Add coverage for capping existing chat history sync to the recent history window.

## [0.4.6] - 2026-06-18

### Fixed

- Store Slack streamed responses as a single finalized bot log entry instead of per-delta fragments.
- Coalesce legacy Slack bot log fragments when bootstrapping chat sessions so platform history is not filled with partial words.

### Tests

- Add coverage for coalescing streamed bot history and logging only finalized Slack responses.

## [0.4.5] - 2026-06-17

### Added

- Rotate shared top-level channel sessions on biweekly Sunday boundaries while keeping thread sessions fixed.

### Changed

- Bootstrap rotated shared channel sessions from the recent two-week chat log window and prevent older log history from being resynced into the active session.
- Harden managed Docker sandboxes with dropped capabilities, no-new-privileges, and a PID limit.

### Fixed

- Report usage summaries when token usage is available even if provider pricing data is missing.

### Tests

- Add coverage for session rotation, thread bootstrap watermarks, sandbox hardening flags, and usage summaries without cost data.

## [0.4.4] - 2026-06-12

### Fixed

- Require exact provider model ID matches when grouping verified admin model availability.

## [0.4.3] - 2026-06-12

### Added

- Group admin model selectors by verified availability for OpenAI and Anthropic keys.
- Log the active provider and model when each agent run starts to simplify server-side debugging.

## [0.4.2] - 2026-06-11

### Fixed

- Resolve custom providers through pi's model registry so conversation settings can select models from `models.json`.
- Resolve attached file paths from the sandbox runtime workspace so image sandboxes upload generated files from the correct host path.

## [0.4.1] - 2026-06-08

### Changed

- Update bundled pi packages to the 0.78.1 line.

### Fixed

- Stream Slack responses with delta-only appends to avoid duplicated message segments and streaming state conflicts.
- Include Slack streaming recipient metadata so threaded streamed replies work in Slack E2E and production workspaces.

### Tests

- Add Slack streaming E2E coverage for delta appends without duplicate text.

## [0.4.0] - 2026-06-07

### Added

- Add streamed response deltas across adapters so replies can update progressively.
- Add Slack reply mode configuration in the admin portal.
- Add event tool CRUD support for listing, reading, updating, and deleting scheduled events, with conversation-scoped listing by default and explicit all-event listing.

### Changed

- Reorganize source modules and centralize shared type definitions for clearer contributor navigation.
- Centralize adapter conversation intake and reduce wrapper indirection across runtime, adapters, commands, config, and web modules.
- Attribute agent Sentry traces with platform and conversation context for clearer operator debugging.

### Fixed

- Persist global settings overrides correctly.
- Warn when invalid custom OAuth service definitions are skipped instead of silently dropping them.

## [0.4.0-beta.0]

### Added

- Add streamed response deltas across adapters so replies can update progressively.
- Add Slack reply mode configuration in the admin portal.
- Add event tool CRUD support for listing, reading, updating, and deleting scheduled events, with conversation-scoped listing by default and explicit all-event listing.

### Changed

- Reorganize source modules and centralize shared type definitions for clearer contributor navigation.
- Centralize adapter conversation intake and reduce wrapper indirection across runtime, adapters, commands, config, and web modules.

### Fixed

- Persist global settings overrides correctly.

## [0.3.2] - 2026-06-02

### Fixed

- Preserve trigger attribution in streamed agent responses so tool-written GitHub comments include the triggering user.

## [0.3.1] - 2026-06-02

### Added

- Add Slack Block Kit response support and document Block Kit implementation lessons.

### Fixed

- Require explicit mentions before Slack thread replies trigger the bot.

### Tests

- Enforce phase-one strict checks and unused export checks.

## [0.3.0] - 2026-06-01

### Added

- Add source directory README guides for contributors navigating adapters, commands, runtime, sessions, sandbox, tools, login, admin, and session-view code.

### Changed

- Centralize chat session bootstrapping through `ChatSessionManager` so Slack top-level and thread sessions share the same log-based history sync path.
- Rename Slack branch/fork terminology to thread/anchor terminology across the adapter, session viewer, and documentation.
- Model session-view related sessions as parent/thread relationships, including fixed-path thread sessions without legacy parent metadata.
- Remove legacy thread fork and snapshot helpers from session storage.

### Fixed

- Anchor session-view thread links on the root turn instead of earlier bootstrapped context messages.

## [0.3.0-beta.0]

### Changed

- Centralize chat session bootstrapping through `ChatSessionManager` so Slack top-level and thread sessions share the same log-based history sync path.
- Rename Slack branch/fork terminology to thread/anchor terminology across the adapter, session viewer, and documentation.
- Model session-view related sessions as parent/thread relationships, including fixed-path thread sessions without legacy parent metadata.
- Remove legacy thread fork and snapshot helpers from session storage.

### Fixed

- Anchor session-view thread links on the root turn instead of earlier bootstrapped context messages.

## [0.2.4] - 2026-06-01

### Fixed

- Make Slack bot-rooted thread session seeds loadable by storing platform-history assistant metadata.

## [0.2.3] - 2026-06-01

### Added

- Add a sandbox resource limit tool for checking and temporarily updating managed sandbox CPU and memory limits.

### Fixed

- Isolate Slack sessions rooted at bot messages so thread replies do not inherit unrelated channel history.

## [0.2.2] - 2026-05-30

### Added

- Add `/admin` portal with token-protected access via `/admin` and `/pi-admin` commands.
- Add admin APIs and UI for conversation settings, global settings, workspace preview, skills, events, session links, and login/vault links.
- Add model selection in the admin portal using `ModelRegistry.getAvailable()` instead of free-text fields.
- Share portal shell chrome across admin, session-view, and login/vault pages.
- Document admin, login, and session token boundaries in `docs/portal-auth-model.md`.

### Changed

- Normalize slash-command feedback into muted compact summaries.
- Align desktop layout widths across all portal surfaces.

## [0.2.1] - 2026-05-27

### Added

- Add expanded command, configuration, deployment, development, session, and skill documentation.
- Add README hero and architecture diagrams.
- Add project agent development rules and Karpathy coding guidelines.

### Changed

- Simplify the README overview and clarify sandbox runtime architecture documentation.
- Simplify file guards and retry helpers.

### Fixed

- Retry attachment downloads.
- Skip retry sleep on the final attempt and clarify retry naming.

## [0.2.0] - 2026-05-23

### Changed

- Renamed the project, CLI, npm package, GitHub repository, documentation, release skill, and sandbox image references to mikan.
- Changed platform credentials to unprefixed env vars (`SLACK_APP_TOKEN`, `SLACK_BOT_TOKEN`, `TELEGRAM_BOT_TOKEN`, `DISCORD_BOT_TOKEN`) while keeping `MIKAN_*` aliases as fallbacks.
- Changed runtime env vars such as `LINK_URL`, `LINK_PORT`, `STATE_DIR`, OAuth scope overrides, and Cloudflare sandbox settings to prefer unprefixed names with `MIKAN_*` fallbacks.
- Raised the minimum supported Node.js version to `>=22.19.0`.
- Updated internal variable, function, type, Docker label, sandbox image, and generated resource names to use mikan naming.
- Added manual dispatch support to the CI workflow.

## [0.2.0-beta.25] - 2026-05-23

### Changed

- Grouped session modules under a single directory.
- Centralized command parsing across adapters.
- Removed explicit `any` usage across the type surface.
- Cleaned unused dependencies.

### Tests

- CI now enforces coverage thresholds.

## [0.2.0-beta.24]

### Fixed

- Session history writes now emit valid assistant messages.

## [0.2.0-beta.23]

### Fixed

- Refresh stale channel history before forking a thread.
- Separate history seeds from live sessions to prevent cross-contamination.
- Materialize channel history when the first thread is created.

### Added

- Scripts to migrate session history and repair orphan thread sessions.

## [0.2.0-beta.22]

### Fixed

- Slack: fork bot response threads from the channel session so replies inherit context.
- Vault: preserve failures when the default shared vault cannot be applied.

## [0.2.0-beta.21]

### Added

- Vault: seed new sandboxes from a shared profile (`sandbox.defaultSharedVault`).

## [0.2.0-beta.20]

### Added

- Sentry: report user-facing failures.
- Auto-reply: surface configured rules in the status command.

### Fixed

- Slack: anchor event-fork sessions correctly (#61).
- Slack: keep session ephemerals scoped to threads.
- Agent: require history search before answering unknown replies.
- Agent: keep quiet tool errors out of chat.

### Changed

- Removed cloud-logging config — log to stdout/stderr and route via your process manager.

## [0.2.0-beta.19]

### Fixed

- Sandbox: bootstrap `gh` git credentials inside managed containers.

## [0.2.0-beta.18]

### Fixed

- Sandbox: update memory swap when applying CPU/memory limits.
- Slack: preserve long replies posted in threads.

## [0.2.0-beta.17]

### Added

- Sentry: store env values and write a `sentry-cli` config for richer error reports.

### Changed

- Bumped `@earendil-works/pi-*` packages.

## [0.2.0-beta.16]

### Performance

- Slack: unblock startup while backfill is running.

## [0.2.0-beta.15]

### Added

- Config: validate JSON files with TypeBox schemas.
- Agent: attribute the trigger (mention/direct/auto-reply/…) in responses.

## [0.2.0-beta.14]

### Fixed

- Login: refresh the sandbox after copying a shared profile.

### Changed

- Simplified command dispatch, token stores, and re-exports (#60).

## [0.2.0-beta.13]

### Added

- Login: gcloud OAuth support.

## [0.2.0-beta.12]

### Fixed

- Auto-reply: persist the resolved session key.

## [0.2.0-beta.11]

### Fixed

- Login: make Slack login ephemeral and refresh vault mounts after credentials change.

### Changed

- Sandbox: update base image and tags.

## [0.2.0-beta.10]

### Added

- Auto-reply: channel trigger rules and a configurable judge model (`llm.autoReply`).
- Slack: native E2E smoke workflow under `e2e/`.

### Fixed

- Auto-reply: use mom-compatible marker files; judge policy never throws and always logs.
- Events: validate one-shot times before scheduling; simplify fresh follow-up sessions.

### Changed

- Onboard: default model is `claude-sonnet-4-6`.
- Separated runtime and control-plane paths.

## [0.2.0-beta.9]

### Added

- Session view: floating composer and per-message copy button.
- Docker sandbox: add `rg` and `fd` to the image.

### Fixed

- Session view: ignore Enter during IME composition; preserve code-block contrast.

## [0.2.0-beta.8]

### Added

- Login: shared vault profiles.
- Session view: improved interactive chat console.
- Slack: harden socket connection and label the platform in the connect log.
- Agent: `ThinkingLevel` type on session parameters.

### Changed

- Sandbox: store the image workspace mount in settings.
- Dropped `vault.json` metadata — directories are the only source of truth.
- Refactored agent runner orchestration into smaller modules.

### Removed

- `UserBindingStore` and `bindings.json` plumbing.
- Log-to-session backfill.

## [0.2.0-beta.7]

### Added

- Sandbox: temporary `boost` command for one-off CPU/memory bumps.
- Slack: mute command summaries.

### Changed

- Migrated `pi-*` packages to the `@earendil-works/` namespace.

### Fixed

- Slack: log messages from external apps; hide bash tool diagnostics.
- Session: ignore history written before a reset.
- Agent: clarify runtime workspace paths in the system prompt.

## [0.2.0-beta.6]

### Added

- Commands: conversation model switch (`/pi-model …`) with `:thinking` shorthand.
- Config: onboarding flow for global settings (`mikan --onboard`).
- Docs: PM2 ecosystem config and production deploy guide.

### Changed

- Config: nest settings schema; align chat platform commands.

### Fixed

- Slack: strip only the bot's own mention from message text.

## [0.2.0-beta.5]

### Added

- Sandbox: Cloudflare sandbox bridge (experimental).
- Tests: unit coverage for `CommandRegistry` and command handlers.

### Changed

- Env: renamed `MOM_*` env vars to `MIKAN_*` (breaking).
- Vault: conversation vault directories are now the source of truth; dropped platform prefix from the conversation vault key.
- Config: `--state-dir` is the single source for settings.
- Tightened command/runtime types and added a `postPrivate` capability.

## [0.2.0-beta.4]

### Changed

- Hardened core writes; unified adapter retry and log helpers.
- Eliminated duplication across adapters, vault, and Slack command factories (#53).

[Showing lines 1-1087 of 1159 (50.0KB limit). Use offset=1088 to continue.]
