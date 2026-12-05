# src/harness

mikan's agent execution module, integrating the pi-durable `Harness` and the `pi-ai` model catalog (ADR 0017). Pi owns durable runs, the turn loop, tool execution, message persistence, retries, compaction, and recovery. mikan supplies prompt sources, authorized execution and tools, response presentation, per-request budgets, delegated-spend accounting, and platform-neutral event translation.

## Run lifecycle

Each run resolves one execution decision in `execution-resolver.ts`: the workspace projection, the `ExecutionEnv`, the runtime paths, and the Vault grant. The prompt sources and the mounts both come from that decision, so what the prompt shows cannot drift from what the filesystem allows.

With a resolver, a runner has no environment until its first run resolves one, so a tool called earlier fails instead of reaching the host. `desktop.ts` builds the one `OpenDesktop` service, which readies an actor's office container through the same resolver and starts its desktop; the composition root hands it to the `/pi-desktop` command, so the command builds no resolver of its own. `prompt.ts` owns prompt construction; `presenter.ts` turns session events into responder operations in two passes: a run observer records telemetry, run accounting, and daemon logs from the raw Pi event, then `run-events.ts` translates the event into a platform-neutral `RunEvent` that the front projection renders through the responder. The front projection reads only `RunEvent`s, so another view of the same run (such as Session View) can consume the same stream without re-deriving state from chat-shaped responder calls. Thinking goes only to diagnostics. The final answer is written once, by `finalizeRunResponse` with `{ final: true }`; the front projection never writes it, because two writers of the final message disagreed about attribution and progress and rewrote it up to three times.

Suggested replies (ADR 0034) are split off at that one write: `suggestions.ts` owns the `↳` mark, the limit, and the prompt section, and `publishFinalResponse` passes the trailing marked lines as `suggestions` beside the text on every platform. The split only parses; whether a reply should have suggestions is the model's decision. The session keeps the reply as the model wrote it, so the lines are in the transcript and in run events, and absent from the chat and `log.jsonl`. The prompt section is added only for a platform whose `MessagingInfo` reports `showsSuggestedReplies`.

Mechanical conventions belong to mikan, not the model. The presenter reacts `saluting_face` (eyes on GitHub) once when a run starts its first work tool, and `appendTriggerAttribution` owns the chat signature, replacing whatever `Triggered by` line the model wrote from habit. The model is asked to sign only GitHub text it writes itself (mostly through `gh`), which mikan cannot see. Each user message already carries its send time, so the prompt no longer sends the model to `date`. Before this, 97% of final answers repeated the signature, the signature instruction prefixed every user message, and each acknowledgement cost a separate model round before any work began.

The system prompt names the folders already in the office's `scratch/` and asks the model to reuse a clone before making another. A thread or `/new` session starts without earlier tool output, so it otherwise could not tell a repository was already there: in production, one office held 23 clones of the same repository. The listing reads one directory level through `pinDirectoryNoFollow`, because the agent owns `scratch/` and could replace it with a link to a host path. It shows at most the 30 most recently changed folders and skips names with control characters, which would otherwise inject lines into the prompt.

The harness binds models, settings, and the execution environment to the `SessionStore` that `src/sessions/` owns, but does not own its persistence, writer lease, or lifecycle.

A run that a previous process left unfinished is aborted before a new prompt unless the platform continues it (ADR 0027): `continueInterrupted()` binds the session like `prompt()` and lets pi-durable continue the pending turn instead of submitting input. Interrupted tool calls are not rerun unless the tool is `replay: "safe"`; the model gets an "interrupted" result, and the system prompt tells it to check and rerun the step.

`HarnessEvent` is derived from the conversation view (`Conversation.watch()`), because Pi has no event stream: a renderer reads state. Pi folds every commit made while a listener runs into one view, so the session never infers what happened from a transition it might not see. What is finished comes from the transcript, by entry ID: each new entry gives `message_end`, a tool result entry gives `tool_execution_end`, and entries that left the view's window before the listener saw them are read from `Conversation.entries()`. What is in progress comes from `pi.live` and is a preview only: the streamed answer, tool `details`, retries, and compactions. A tool starts when its slot runs or, at the latest, when its result arrives, with the arguments from the assistant entry. A nested codemode call exists only in `pi.live` and its slot goes when its caller settles, so a listener slower than the call does not see it. The session adds what Pi has no state for: budget stops and retry bounds. `text_delta` is the text each view added to the in-flight answer, so the deltas of an answer add up to its committed text. It does not emit run and turn boundaries; a run ends when `prompt()` settles. Pi writes an aborted assistant entry only when a partial was committed, and the model context omits errored and aborted answers, so read a run's answer from `lastRunMessages` and its outcome from `getLastRunStats().status`. The session keeps no transcript copy: read the model context and context size from `SessionStore` (`buildSessionContext`, `getContextTokens`). Context size follows Pi's rule: the usage of the newest successful answer after the latest compaction, unknown until one exists.

Pi supplies each conversation's provider `sessionId`; mikan does not replace it with the platform-facing session ID. mikan still wraps the model catalog for budgets and to know whether a request is in flight when it logs an abort, because pi-durable does not expose provider transport admission. The abort log marks a request from its `onPayload` call, not from `pi.live.generation`: a generation exists while credentials resolve and before the transport starts, so it cannot tell whether a provider ever received the request, and an abort during auth, a tool, or retry backoff must not be reported as an aborted LLM request.

### Cancellation and budgets

A configured `maxDurationMs` requests cancellation at the deadline, including provider, tool, retry, and compaction waits. Budgets are checked before every provider request, including compaction summaries; a request over the LLM-call budget is answered locally as aborted instead of being sent. Usage comes from the conversation's `pi.usage` document, so compaction spend counts too.

Cancellation is cooperative: providers and tools must honor their abort signal. The session stays active until outstanding work and event listeners settle, including authentication resolvers that do not accept an abort signal. Completed run duration is fixed when `prompt()` settles. Pi saves the admitted user request before initial compaction; that request remains in history after cancellation.

### Compaction

Pi compacts in the background as context approaches its threshold, blocks the next request only above `contextWindow - reserveTokens`, and compacts once after a context-overflow error. mikan no longer starts a separate idle compaction between runs.

### Public integration API

Use `setSystemPrompt(text)` between prompts instead of mutating the removed `session.agent.state.systemPrompt` property. The underlying low-level `Agent` is no longer exposed. Per-prompt tool grants use `prompt(text, { tools })`; subsequent prompts use the session's default tools unless overridden again.

Execution tools fail without the run's authorized sandbox `ExecutionEnv`; there is no implicit host fallback.

Compaction belongs to Pi; `SessionStore` writes compaction entries only when `mikan migrate` imports older sessions.

## Host MCP capabilities

The session-owned `SessionStore.connectMcp()` acquires MCP connections under the session writer's lifetime and returns only the tools; the agent runner does not retain a separate cleanup handle.

MCP tools are harness-native tools, so each call receives the turn's execution env. `mcp-result.ts` bounds a result's text by Pi's `DEFAULT_MAX_BYTES`/`DEFAULT_MAX_LINES`, the same limits as `read` and `bash`. The full result is spilled, as indented JSON so `read` and `grep` work line by line, through the execution env to `.mikan/mcp-output/` beside the conversation's directory, the parent of the runtime cwd (oci mode: the container's `/workspace/.mikan`, outside the office mount, so a spilled result is neither kept nor readable from another office), and the notice names that path. MCP tools are wrapped with `withSecretRedaction`, which scrubs only mikan's own manifest secrets.

Per-server connection/discovery failures close that client's transport and leave other servers usable. Admin verification can use `loadMcpTools()` directly and must dispose its short-lived validation result.

Installation materializes a preset into the existing global/conversation settings map; there is no second catalog of installed state.

Creating the default OpenConnector entry (`open-connector.ts`) is single-flight per office, and a failure leaves settings untouched and is logged. The loader passes tool arguments through unchanged — connection selection is the server's own concern.

The default OpenConnector token is host-side authority: `OPENCONNECTOR_ADMIN_TOKEN` is sent only to the origin of the deployment's `OPENCONNECTOR_ENDPOINT` and never enters settings, the Vault, or a sandbox. The runtime token it mints names one Slack or GitHub office and is saved as an ordinary conversation `mcpServers` entry, only when neither settings scope declares `open-connector`.

The platform trust gate runs before provisioning and loading: an `open-trigger` runner gets an empty MCP map, so no configured server is launched. Trust is fixed for an `OfficeAddress` and is not a runner cache key. MCP connection setup/cleanup is not performed per turn.

## Skills

Skills come from the authorized workspace or conversation prompt sources, so scripts and templates beside `SKILL.md` remain available to the agent.

mikan deliberately does not load executable plugins from state directories. New host behavior is implemented in the repository and exposed through explicit platform, runtime, tool, or Sandbox interfaces.

## Jev

`jev.ts` asks Jev, a typed-decision model that scores a shared `state` against boolean, choice, and score questions instead of generating text, through pi-ai's classifier support (`Models.classify()`). It uses the first of pi-ai's built-in Jev models whose provider has a key, OpenRouter first, so a deployment picks its Jev source with the key it holds. `main.ts` hands it the daemon's `MikanModels` through `useJevModels`, so a `models.json` entry that gives a built-in provider only a `baseUrl` and `apiKey`, as Pi documents for proxies, sends Jev through that proxy with that key. Without that call, as in a test, `jev.ts` builds pi-ai's built-in catalog with mikan's `readEnv` auth context. `useJevModels` is a process-wide binding because the five call sites span adapters and harness and none of them otherwise receives `MikanModels`. `evaluateWithJev` is a plain function callers use directly — each call site owns its questions and interprets the returned probabilities. It keeps the caller-facing contract this file has always exposed: a text `state` is sent as `{ "text": … }`, and JSON instructions or criteria are sent as JSON text, because pi-ai's classifier context takes an object state and string questions. A missing key surfaces as `JevNotConfiguredError` before a request; a failed or aborted classification as `JevRequestError`.

Jev is reached two ways — the harness-internal decision point (Slack auto-reply `addressed`) and the `jev` tool (`tools/jev.ts`, a direct pass-through the model composes state/questions for itself) — both through this one `evaluateWithJev`. Harness-internal call sites never show the model the result and fail closed to the pre-Jev rule when the key is missing; the tool surfaces a missing key as a tool error the model sees, since it must then judge or act for itself. `evaluateWithJev` requires a `caller` option naming which of the three call sites is asking, and reports every call's token usage, cost, and duration to `recordJevOutcome` (`../observability/index.js`, tagged `agent.jev.*`) regardless of outcome — Jev spend is otherwise invisible in Sentry/OTel next to the primary chat model's per-run cost, and instrumenting inside this one function covers all three call sites instead of each one remembering to report it. The report never carries the judged state, questions, or answers.

## Boundaries

- Sandbox filesystem/process operations cross only through Pi's `ExecutionEnv`; Sandbox owns container provisioning and the environment implementations while the harness resolver supplies the authorized execution plan and readiness callback.

## Run control

`SessionStore.inspectExecution` reads whether Pi has a run open through the office's shared storage (`OfficeStorage.acquire`); it does not create a runner.

Runner cancellation is remembered across prompt preparation. Stop before Pi starts prevents a later prompt. Final renderer replacements propagate transport failure, unlike best-effort incremental updates.
