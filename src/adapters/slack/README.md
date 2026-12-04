# src/adapters/slack

This directory implements the Slack platform adapter and Slack-specific session/thread rules.

## Behavior notes

- Outgoing text is mention-resolved and rendered to Block Kit on every path that
  carries response source: `postMessage`, `updateMessage`, `postInThread`, and
  the streaming calls (`chat.startStream` / `chat.appendStream` send
  `markdown_text`). A mention split across two stream deltas stays unresolved in
  the provisional text; the final canonical `updateMessage` render resolves it.
  `userName` wins over `displayName` when both match a name.
- Incoming text arrives with `&`, `<`, and `>` escaped as `&amp;`, `&lt;`, and `&gt;`. Every inbound path (live events, backfill, and external-bot messages) undoes the escaping before the office log or the runtime sees the text, because the model otherwise reads `&amp;&amp;` where the user typed `&&`. Slack's `<@U…>`, `<#C…>`, and `<url>` markup is left intact.
- Every Slack input takes one path (ADR 0036): `normalizeSlackMessage` (`input.ts`) turns a live `message` event, a history message, or a thread reply into the same facts; the first sighting of its occurrence ID appends a receipt (`receipts.ts`, `receipts.jsonl` in the office State dir) and a duplicate is acknowledged and dropped; Slack is acknowledged; `decideSlackInput` returns run, stop, or record once and the result is stored with the receipt; the message is appended to `log.jsonl`; a run is submitted under the occurrence ID as pi-durable's `requestId`. A mention is a fact of the message text. `app_mention` and `message` enter the same path and name the same occurrence, so whichever arrives second is the duplicate; `app_mention` cannot be dropped, because the manifest subscribes to no `message.mpim` and a group DM's mention arrives only as `app_mention`. A button tap's occurrence is Slack's `action_ts`.
- Nothing may come between the receipt and the acknowledgement: Slack redelivers after 3 seconds, and the auto-reply judgement, the join gate, and attachment downloads all take longer.
- A receipt an earlier process left unfinished is the only thing a later delivery may claim again. After a restart `readMissedHistory` rereads from the oldest such receipt of the last hour (else the newest receipt, else the newest logged `ts`) and reads the replies of threads active in the last day, because `conversations.history` returns no replies. Of what it finds, the newest mention or DM of the last hour in each session runs; the rest is recorded. A stop is never replayed. Before a claimed-again input runs, `SessionStore.hasRequest` is asked, so a run that was admitted before the process stopped, and continues under ADR 0027, is not started twice.
- `log.jsonl` is not read to decide a duplicate. Its `ts` values only keep a history read from appending a line twice and from treating an already logged message as missed, for messages older than the receipts (an upgrade, a rejoin).
- mikan's own `channel_join` message reads the channel's messages from before the join into the log (ADR 0035); live inputs of that channel wait for the read in `handleMessageEvent`, after the acknowledgement. Replies of the 200 newest earlier threads are read after that, in the background (`readJoinThreads`), so nothing waits for them. Only the join triggers it: a fresh state directory must not read every channel mikan is already in. A join read never answers what it reads. `handleInput` is shared with the history reads, so it must not wait for the join read itself.
- Slack file URLs need the bot token. `downloadSlackFile` sends it only to HTTPS `slack.com` hosts, retries transient failures, and hands the items to `saveIncomingAttachments`.
- `blocks.ts` slices prose verbatim into `markdown` blocks so Slack owns prose rendering (ADR 0001); GFM tables become `table` blocks, and a plain-text fallback is derived for notifications.
- On `msg_too_long`, `response-lifecycle.ts` shrinks the prefix and continues in the thread.
- Native streaming (`chat.startStream`) is used only for replies in a thread: in an ordinary channel Slack rejects a stream without `thread_ts`. Top-level and DM replies are updated with `chat.update`, paced by the progressive renderer.
- While a buffered reply is being written, it ends with `...` as its own paragraph. Slack rejects an update that turns a message of `rich_text` blocks into one of only a header or table (`block_mismatch`), and an inline `...` joined the last heading or table cell, so the separate paragraph keeps the shape Slack accepts while headings and tables grow. The final write drops it.
- `slack_blockkit` takes Markdown `text` and `buttons` or a `menu`; the text goes through `renderSlackBlocks`, the conversion every reply uses, and the tool appends one `actions` block. It refuses raw Block Kit JSON and a message with nothing to click. It is confined to the run's conversation thread and to messages it posted, which `blockkit-ownership.ts` records in the office's State dir (`slack-blockkit.json`) when the tool posts; a `slackBlocks` line in `log.jsonl` proves nothing, because the sandbox can write that file. Interactions return through `block_actions` as `[Slack action] <action_id>: <value>` conversation events; `action_id` is `button_<n>` or `menu`. `src/test/slack-markdown-conversion.test.ts` pins the conversion with a snapshot.
- Suggested replies (ADR 0034): `suggested-replies.ts` owns the `actions` block that carries a final reply's `suggestions`, its block ID, and its action ID prefix. The block is appended after `renderSlackBlocks`, on the last message of the reply: the only message, or the last continuation of a split one. The renderer always writes such a final with `chat.update` or `chat.postMessage`, also after a native stream, because `chat.appendStream` carries no blocks. The reply goes out without buttons when the rendered blocks leave no room, when Slack rejects the message with them (one retry without), on the `msg_too_long` fallback, and for slash command replies. A tap is a `block_actions` event whose action ID has the prefix: it becomes the tapping person's message with the button's value as its text, queued like any other interaction, and the message is then updated with the payload's blocks, the suggestions block replaced by a context line naming who tapped which line. Slack returns its stored form of the blocks in that payload, not the `markdown` blocks mikan sent; the update sends them back unchanged. A tap's run gets no reaction: its ID (`SLACK_ACTION_TS_PREFIX`) is not a Slack timestamp.
- `update-diagnostics.ts` records content-free `chat.update` rejection breadcrumbs for at most 128 message identities over ten minutes and never changes payloads, errors, or retries.
- `@slack/socket-mode` (2.x with `ws`, and 3.x with undici) sets no deadline on `apps.connections.open` or the WebSocket handshake, so a peer that accepts TCP and never answers stalls startup or a reconnect forever without a log line. `SlackSocketAgent` destroys a socket that stays silent for 30s, and socket-mode then retries on its own. `ws` calls `setTimeout(0)` once the upgrade completes, so an idle live connection is never cut; the ping monitor (`clientPingTimeout`) covers it from then on. The agent depends on that `ws` behavior, so recheck it when moving to socket-mode 3.x.
- `close` and `connected` socket events log `Slack connection lost; reconnecting` and `Slack reconnected after Ns`; socket-mode 2.x emits neither `disconnect` nor `unable_to_socket_mode_start`.
- `@slack/socket-mode` rejects `start()` with `undefined` when `disconnect()` interrupts a connection attempt. `start()` treats that rejection as a normal stop once `stop()` has run; otherwise `main.ts` would log `Failed to start bot undefined` and exit with code 1 in the middle of a graceful shutdown.
- mikan does not use Slack's agent surface beyond the working status. It still acknowledges `app_home_opened`, `app_context_changed`, and the two `assistant_thread_*` events, because an app configured by hand may stay subscribed and Slack redelivers an event nobody acknowledges.

## App configuration

- `app-config.ts` owns the Slack app manifest; `deploy/examples/slack-app-manifest.json` must equal `slackAppManifest()`, and slash commands come from the command manifest. With `slack-config-token.json` in the state directory, startup rotates the token, exports the live app, and replaces it when it differs, so the live app equals the manifest plus `slack.json`'s display fields (ADR 0026). Sync failures are logged and never stop startup.
- Rotation revokes the previous access token, while the previous refresh token keeps working for a while, so the newest pair is saved before any other call. Two installs sharing one token revoke each other's access tokens.
- Slack sets some fields itself and ignores what is sent for them: `features.app_home.agent_tasks_enabled` is on for apps created after Slack added it and absent on older ones. The comparison skips these fields; otherwise every start would update the app.

## Runs

Task threads were removed (ADR 0032). A thread that a task started before the removal is an
ordinary thread session: a reply there runs a normal turn.

Every Slack run outlives a restart (ADR 0027). The Slack platform reports
`continuesInterruptedRuns`, so shutdown neither waits for its runs nor aborts
them, and `stop()` closes the queues without waiting. At startup, before the
socket connects and before backfill, the bot asks `SessionStore.continueInterrupted`
for each channel, posts "Restarted for an update; continuing." where each
interrupted session replies, and queues a run with `continuedRunId(sessionKey)`,
which continues the pending turn instead of submitting input. The run acts as the
user in the session's last `mikan.run_cause` entry (`SessionStore.lastRunUser`),
never as a user named in `log.jsonl`. It runs before the
socket connects because the first message to an office would otherwise open it
and abort its interrupted runs. A message queued behind a run but not yet started
when the process stops keeps an unfinished receipt and runs after the restart when it
is less than an hour old (ADR 0036).

An event that names a session, such as a background job notice (ADR 0033), gets no anchor message
and is offered to that session's queue, where it waits only for that session's running turn. It is
answered in the thread its session key names, also when the event carries no `thread_ts`: a job
started in a scheduled event's anchor thread has a thread session but no thread on its message. An
event without a session is a scheduled event: it posts its anchor at the top level and runs in the
anchor's thread, after the conversation's queue.

Magic-word stop carries the source thread independently of the execution target
(which may fall back to a parent session). Its acknowledgement and final update
stay in that source thread. Shared-channel bare thread `stop` reaches control
intake even though ordinary unmentioned thread messages do not trigger runs.
