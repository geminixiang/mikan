# What the official Pi packages already do that mikan does itself

Date: 2026-12-04. Survey of the Pi 1.8.0 packages (pi-durable, pi-ai, pi-mcp, pi-codemode, pi-env, chord, pi-schema, pi-telemetry, pi-images, pi-client, pi-protocol, pi-agent-core, pi-coding-agent, pi-web-ui) against mikan's own modules, read from each package's README, changelog, and type declarations. Each row is a lead, not a decision: it needs the research and eval steps of AGENTS.md before code changes.

## Leads, by size of the mikan code they could replace

| mikan code                                                                                                               | Lines       | Pi capability                                                                                                                                                                                               | What would stay in mikan                                                                                                                                                                                                     | Confidence                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------ | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Scheduled events: `src/events/index.ts`, `scheduler.ts` (croner timers in the daemon)                                    | about 640   | pi-durable durable tasks: `runtime.sleepUntil()` / a `sleeping` commit survives restarts and wakes at `until`; signals wake a sleeping task from outside                                                    | Cron expression to next time, the anchor post on the platform, the event file format the model writes                                                                                                                        | medium: periodic events need a task that re-sleeps; event files are the model's interface (ADR) |
| Background jobs watcher: `src/events/jobs.ts` (polls every job with `setInterval`)                                       | about 280   | pi-durable "Tools that park": a tool returns `{ kind: "wait" }` / `{ kind: "sleep", signals }` and runs again when woken; `harness.signal()` delivers the exit from outside                                 | Starting the command in the sandbox and noticing its exit                                                                                                                                                                    | medium                                                                                          |
| Usage and cost accounting                                                                                                | about 40    | `docs["pi.usage"]` per conversation and `harness.usage()`                                                                                                                                                   | Already on Pi: `MikanAgentSession` watches `pi.usage` and takes a run's usage as the difference, and `SessionStore.spend` reads `UsageDoc`. Only four small summing helpers and the call-count budget (a policy) are mikan's | corrected after reading the code: little to gain                                                |
| Message queue per session: `MessagingEventQueue`, `MessagingQueueMap` in `src/adapters/shared.ts`, busy policy in intake | about 200   | pi-durable inbox: `submit` with `whenBusy: "followup"                                                                                                                                                       | "steer"                                                                                                                                                                                                                      | "reject"`, `whenIdle`, stored in `docs["pi.inbox"]`                                             | Platform reactions and the order of platform events before submission | medium: scheduled events and stop also go through the queue |
| MCP: `parseStandardMcpServers`, exposure modes, `renderMcpServersSection` (`mcp.ts`), result bounding (`mcp-result.ts`)  | about 450   | pi-mcp `validateMcpServerConfig` and `/config-schema`; `limitMcpContent` (20 KB, spills the full text); `createMcpToolName`; code-mode namespaces per extension (pi-durable 1.6) list servers in the prompt | Presets, OpenConnector default token, settings storage                                                                                                                                                                       | high                                                                                            |
| Stdio MCP servers run on the host (`StdioTransport` in `mcp.ts`)                                                         | —           | pi-mcp `PipeTransport` over pi-env `openProcess()` runs the server in the conversation's execution environment                                                                                              | Nothing new                                                                                                                                                                                                                  | high; also closes a host-exposure gap                                                           |
| `read` image resizing (1.6.0)                                                                                            | about 100   | pi-durable `images/fit` `createFitImagesExtension` fits images from every tool (MCP, code mode), plus pi-images                                                                                             | —                                                                                                                                                                                                                            | high                                                                                            |
| Observability: Sentry and OpenTelemetry SDK wiring (`src/observability`)                                                 | about 940   | pi-telemetry is vendor-neutral contracts; Pi packages report through `Context` telemetry                                                                                                                    | Exporter configuration (OTLP endpoint, Sentry DSN)                                                                                                                                                                           | low: Pi does not ship OTLP or Sentry exporters; check what mikan records that Pi already emits  |
| Session View page (`src/adapters/web/session-view`)                                                                      | about 2,100 | `Conversation.watch()` gives the whole UI state (`pi.live`, `pi.inbox`, `pi.usage`); chord `/web`, `/react`, `/surfaces`; pi-web-ui components                                                              | Authentication and the office scope                                                                                                                                                                                          | low: a different UI stack                                                                       |

## Proofs of concept (2026-12-04)

Scripts in `.workspace/pi-poc/` on the Pi 1.8.0 branch, using only public package APIs and mikan's own functions for comparison.

### 1. MCP

**A. Config.** Eight entries through mikan's `parseStandardMcpServers` and pi-mcp's `validateMcpServerConfig`. Both reject a missing transport and a bad URL. pi-mcp keeps fields mikan drops without a word (`oauth`, `cwd`, `timeout`) and keeps unknown fields such as mikan's `exposure` for the application to check. One difference: an entry with both `command` and `url` is `http` for pi-mcp and an error for mikan; mikan keeps that check on top.

**B. Large results.** Same inputs through mikan's `guardMcpToolResult` and pi-mcp's `limitMcpContent`; both spill the full text to a file the model can read.

| Input                                        | mikan gives the model                                                          | pi-mcp gives the model                                                                         |
| -------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| Metabase-like SQL result, 2,000 rows, 295 KB | 970 bytes: a digest with three rows shortened, row count, columns, status kept | 20.7 KB: the head and tail of the JSON (about 130 rows, row count, status), not parseable JSON |
| Log, 5,000 lines, 364 KB                     | 50.8 KB: the head only, the last line missing                                  | 20.7 KB: head and tail, the last line kept                                                     |
| Small result                                 | unchanged                                                                      | unchanged                                                                                      |

mikan's digest drops from 295 KB straight to under 1 KB although its budget is 50 KB, because its first digest level already shortens every array to three items. For logs, where the end usually matters, a head-only cut loses it. Neither is clearly better for SQL; Metabase is the most-called MCP server in production (820 `execute_sql` calls in 30 days), so the choice needs an eval with real questions.

**C. Prompt.** A Harness with one extension per MCP server (`namespace`) and the code-mode extension, and a faux model that records its request. Pi's code-mode section lists each server's namespace and description, also a server with no tools yet, and declares its tools (`execute_sql`). mikan's `mcp_servers` section (270 characters for two servers) says the same servers' tools are "not declared to you", which is no longer true on Pi 1.6+.

**D. Stdio servers.** The same minimal stdio MCP server started by `StdioTransport` (mikan today) and by pi-mcp `PipeTransport` over pi-env `openProcess()` in a capability-less container of the published sandbox image.

|                                          | Host (today)                | Sandbox                                                     |
| ---------------------------------------- | --------------------------- | ----------------------------------------------------------- |
| Runs on                                  | the mikan host (here macOS) | the container (linux/x64)                                   |
| Can read the host's `~/.mikan/mikan.env` | yes                         | no                                                          |
| Connect, list, call                      | 25 ms                       | 378 ms, including deploying the daemon, under x64 emulation |

mikan passes only allowlisted environment variables to the host process, so environment secrets do not leak that way; the file system does, with the daemon user's rights (root in production).

**Shipped (prompt and exposure).** Production settings (2026-12-04): 50 conversation `open-connector` entries and one global Metabase entry, all HTTP; no stdio server and no `exposure`. The `mcp_servers` section and `exposure: "deferred"` were removed; each server is an extension with `mcpServerNamespace()`. Acceptance eval (`.workspace/mcp-eval`, Slack bot, conversation runtime, real stdio MCP servers):

| Case                                                                                        | main         | After                                   |
| ------------------------------------------------------------------------------------------- | ------------ | --------------------------------------- |
| M1 two servers: times a server's description appears in the request                         | 2            | 1                                       |
| M2 a server without a description is listed with its instructions' first line               | yes          | yes                                     |
| M3 a code-mode script calls an MCP tool and the model gets the result                       | yes          | yes                                     |
| M4 a server set to `exposure: "deferred"`: reachable from code mode / through `tool_search` | yes / yes    | yes / no (accepted: no production user) |
| M5 20 servers of 15 tools: request size                                                     | 40,527 chars | 39,071 chars                            |

**Result bounding: kept.** Real-model eval (`.workspace/mcp-bound-eval`, OpenRouter `openai/gpt-6-luna`): a 2,000-row, 295 KB Metabase-like result, three questions that need every row (top publisher by clicks, rows on one date, top campaign by clicks), five runs each, a real shell to read the spilled file.

|                           | mikan `guardMcpToolResult` (digest) | pi-mcp `limitMcpContent` (head and tail) |
| ------------------------- | ----------------------------------- | ---------------------------------------- |
| Correct answers           | 14 / 15                             | 10 / 15                                  |
| Tool calls per question   | 4.4                                 | 5.3                                      |
| Input tokens per question | 3,483                               | 68,794                                   |
| First result              | 900 bytes                           | 20.7 KB                                  |

The digest shows the shape and points at the full file, and the model computes the answer from it; with 130 rows in view the model more often answered from them. mikan keeps its own bounding.

Still open: stdio servers in the sandbox (no production stdio server; documented as running on the host for Marketplace presets).

### 2. Images

A 4,000x3,000 PNG (5.47 MB base64) in an MCP result. mikan passes it to the model unchanged, above the default limits (2,000 px, 4.5 MB). pi-durable `fitImages` with the Photon processor returns a 0.49 MB JPEG in 775 ms. mikan's `read` already fits images with Pi's processor; the gap is every other tool.

Shipped: the session installs `createFitImagesExtension` with the processor `read` uses. Acceptance eval (`.workspace/images-fit-eval`, Slack bot, conversation runtime, a real stdio MCP server, faux vision model):

| Case                                                 | main                                                      | After                                                       |
| ---------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------- |
| F1 deferred MCP tool returns a 4000x3000 screenshot  | PNG 4000x3000, 5.47 MB                                    | JPEG 2000x1500, 0.49 MB, +0.75 s (first image loads Photon) |
| F2 code-mode `image()` of a 2600x1600 MCP screenshot | PNG 2600x1600, 1.87 MB                                    | JPEG 2000x1231, 0.38 MB, +0.27 s                            |
| F3 guard: a 200x100 image                            | unchanged                                                 | unchanged, same bytes                                       |
| F4 code-mode `image()` of the 4000x3000 screenshot   | script fails: QuickJS `out of memory in regexp execution` | same (accepted: inside pi-codemode, before any hook)        |

### 4. Scheduled events and job watching as durable tasks

`poc4-durable-schedule.ts`: three pi-durable tasks in an extension, on a SQLite file, with the Harness closed from +2.5 s to +4.5 s and reopened, as a daemon restart does. Delivery is a host callback, standing in for the platform's `enqueueEvent`, because an event still posts its anchor through the platform.

| Scenario                                                                                       | Due                      | Delivered                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One-shot                                                                                       | +2.0 s                   | +2.0 s                                                                                                                                                                                                                     |
| One-shot due during the downtime                                                               | +3.0 s                   | +4.5 s, at reopen (mikan fires a late one-shot at start too)                                                                                                                                                               |
| Periodic every 1.5 s, four times                                                               | +1.5, +3.0, +4.5, +6.0 s | +1.5, +4.5, +4.5, +6.0 s: both occurrences missed in the downtime ran at reopen. The POC computes the next time from the previous one; computing it from the clock after each fire skips missed ones, as croner does today |
| Job watch: sleeps on an exit signal, limit at +60 s; the host signals exit 0 after the restart | —                        | +4.5 s, "exited 0" (`signal` answered `delivered`)                                                                                                                                                                         |
| Job watch without an exit, limit at +6 s                                                       | +6.0 s                   | +6.0 s, "hit its limit"                                                                                                                                                                                                    |
| One-shot aborted after the restart, before it was due                                          | +4.0 s                   | never (`abortTask` answered `marked`)                                                                                                                                                                                      |

The Harness runs no task until `resume()` (or a submit, wait, signal, or abort) starts its scheduler; mikan already calls `resume()` after opening a storage.

`poc4b-long-sleep.ts`: a sleep 30 days out stays asleep. **mikan's scheduler fires such an event at once today**: it passes the delay to `setTimeout`, which Node sets to 1 ms above 2^31 ms (about 24.8 days), with only a `TimeoutOverflowWarning`. Any one-shot event scheduled more than 24.8 days ahead fires when it is created.

What stays in mikan either way: the event files the model writes (`index.ts`), cron parsing, delivery through the platform, and noticing a job's exit. pi-env's `openProcess` reports a program's exit without polling, but the daemon kills its programs when the connection is lost, so a job would not survive a restart, which ADR 0033 requires; the exit file and its poll stay. A parked `bash_background` call is not the replacement: a parked tool keeps the run open until it wakes, while ADR 0033 answers at once and delivers the end as a new message. What moves to Pi: timers and cron lifecycle (`scheduler.ts`), the job records and their delivered/limit bookkeeping (`jobs.json`), and surviving a restart.

### 3. Usage

No proof needed: the code already reads `pi.usage` (see the table).

## Already on the official path

- Code mode and `tool_search` (pi-durable), subagents as owned conversations (pi-durable "Abort and Subagents"), run events from `Conversation.watch()`, the classifier for `jev` from pi-ai's catalog, remote execution through pi-env `RemoteExecutionEnv`.

## Suggested order

1. Images: install `createFitImagesExtension` (proved; smallest change, fixes oversize MCP images).
2. MCP: drop the `mcp_servers` section and the exposure modes for Pi's namespaces; validate entries with `validateMcpServerConfig`; run stdio servers in the sandbox. Result bounding (`mcp-result.ts` vs `limitMcpContent`) waits for an eval on Metabase questions.
3. Fix the 24.8-day overflow now, whatever else is decided: a one-shot event past that range fires at creation.
4. Scheduled events, then job records, as durable background tasks of the office storage (proved for timing, restart, signals, abort); delivery and exit detection stay.
5. The queue onto the inbox, after 4, because events share it.
