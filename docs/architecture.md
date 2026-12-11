<!-- Generated from architecture.toml by `npm run architecture`; edit that file, not this one. -->

# Architecture

Each production file belongs to one block, and each block is the sole owner of its concepts.
An arrow points from a consumer to the owner whose contract it uses, labelled with the concepts.
Only `src/main.ts` may wire concrete implementations across blocks.
Every product block may use Infrastructure's contract; Infrastructure uses no product block.
Only `src/env-manifest.ts` reads the process environment; other code receives typed configuration.
A planned operation is approved but has no symbol yet: it grants no import.

```mermaid
flowchart LR
  edge[Edge]
  identity[Identity]
  office[Office]
  run[Run]
  pi[Pi driver]
  vault[Vault]
  sandbox[Sandbox]
  edge -->|Submission and control, Schedule| run
  edge -->|Person and run cause (planned)| identity
  edge -->|Enrollment (planned)| vault
  edge -->|Conversation address, GitHub address codec, Platform channel kind, Office handle, Settings read, Settings apply, Conversation log| office
  run -->|Person and run cause (planned)| identity
  run -->|Conversation address, GitHub address codec, Office handle, Workspace projection, Settings read, Conversation log| office
  run -->|Selection (planned)| vault
  run -->|Execution leases (planned)| sandbox
  run -->|Turn driver, Transcript| pi
  vault -->|Person and run cause (planned)| identity
```

## Blocks

| Block | Sole owner of | Files |
| --- | --- | --- |
| Edge | transport evidence, UI, boot, offline upgrade orchestration | `src/adapters/`<br>`src/cli/`<br>`src/main.ts`<br>`src/migrations/`<br>`src/content.config.ts` |
| Identity | Person(platform, user), sender authority, persisted cause codec | none yet |
| Office | conversation address, workspace projection, conversation log, host settings | `src/office/`<br>`src/settings/` |
| Run | turn admission, session binding, schedule/event and job records, deadlines and delivery | `src/runtime/`<br>`src/events/`<br>`src/sessions/session-key.ts`<br>`src/sessions/chat-history-sync.ts`<br>`src/sessions/history-line.ts`<br>`src/harness/execution-resolver.ts` |
| Pi driver | model invocation, prompt, transcript access and streaming | `src/harness/budget-stop.ts`<br>`src/harness/continued-run.ts`<br>`src/harness/desktop.ts`<br>`src/harness/http.ts`<br>`src/harness/jev.ts`<br>`src/harness/mcp-result.ts`<br>`src/harness/mcp.ts`<br>`src/harness/models.ts`<br>`src/harness/open-connector.ts`<br>`src/harness/presenter.ts`<br>`src/harness/prompt.ts`<br>`src/harness/run-events.ts`<br>`src/harness/runner.ts`<br>`src/harness/session.ts`<br>`src/harness/skills.ts`<br>`src/harness/suggestions.ts`<br>`src/harness/tool-args.ts`<br>`src/harness/types.ts`<br>`src/harness/tools/`<br>`src/sessions/session-store.ts`<br>`src/sessions/compaction-summary.ts`<br>`src/sessions/slot-pool.ts`<br>`src/sessions/types.ts` |
| Vault | family schema, personal enrollment, signatures, verified material | `src/vault/` |
| Sandbox | container identity, mounts, leases, process groups and cleanup | `src/sandbox/` |
| Infrastructure | safe file I/O, the deployment-env reader, diagnostics, value guards | `src/infrastructure/`<br>`src/observability/`<br>`src/file-guards.ts`<br>`src/env-manifest.ts`<br>`src/log.ts`<br>`src/package-version.ts`<br>`src/unknown-values.ts` |

## Concepts

| Concept | Owner | Meaning | Consumers | Contract | Planned, not importable | Tests |
| --- | --- | --- | --- | --- | --- | --- |
| Intake | Edge | Authenticated transport evidence, UI and OAuth, and reply callbacks, started and stopped by the composition root | composition root | none yet | `startIntake(configSlice, ports) -> stop (composition root only)` | `src/test/adapters-intake.test.ts` |
| Person and run cause | Identity | One platform-scoped Person constructor; the cause of a run, which permits personal selection only for the sender's own eligible message with a DM binding; the persisted cause codec | Edge, Run, Vault | none yet | `person(platform, verifiedUserId) -> Person (Edge, Run)`<br>`cause(person, verifiedOrigin, existingDM?) -> Cause (Edge, Run)`<br>`encodeCause / restoreCause(trustedHostRecord) (Run)` | `src/test/office-sessions.test.ts` |
| Conversation address | Office | A platform and raw conversation ID, the office key hashed from them, and the conversation kind | Edge, Run | `src/office/types.ts#OfficeAddress`<br>`src/office/types.ts#OfficeKey`<br>`src/office/types.ts#PlatformName`<br>`src/office/types.ts#ConversationKind`<br>`src/office/index.ts#createOfficeAddress`<br>`src/office/index.ts#officeKey`<br>`src/office/index.ts#sameOffice`<br>`src/office/index.ts#assertPlatformName`<br>`src/office/index.ts#isOfficeKey` | none | `src/test/office-address.test.ts` |
| GitHub address codec | Office | The conversation ID of a GitHub issue or pull request, built and parsed | Edge, Run | `src/office/index.ts#buildGithubConversationId`<br>`src/office/index.ts#parseGithubConversationId`<br>`src/office/types.ts#GithubConversationRef` | none | `src/test/office-address.test.ts` |
| Platform channel kind | Office | The channel kind an authenticated platform event reports, recorded and read for an office | Edge | `src/office/projection.ts#readPlatformChannelKind`<br>`src/office/projection.ts#recordPlatformChannelKind`<br>`src/office/types.ts#PlatformChannelKind` | none | `src/test/office-visibility.test.ts` |
| Office handle | Office | The handle the Office operations take; openOffice is planned to replace direct use of Workspace.office | Edge, Run | `src/office/types.ts#Office`<br>`src/office/types.ts#Workspace` | `openOffice(address) -> office (Run)` | `src/test/office-layout.test.ts` |
| Workspace projection | Office | The view of the workspace a run's sandbox gets | Run | `src/office/projection.ts#resolveWorkspaceProjection`<br>`src/office/types.ts#WorkspaceProjection` | none | `src/test/office-visibility.test.ts` |
| Settings read | Office | Typed reads of global and per-conversation host settings | Edge, Run | `src/settings/index.ts#loadGlobalSettings`<br>`src/settings/index.ts#resolveConversationSettings`<br>`src/settings/index.ts#loadGithubSettings`<br>`src/settings/index.ts#loadSkillPatterns`<br>`src/settings/index.ts#loadScopeMcpServers`<br>`src/settings/index.ts#loadOfficeVisibilityOverride`<br>`src/settings/index.ts#slackConversationAutoReplyMode`<br>`src/settings/index.ts#findUnusedSettings`<br>`src/settings/index.ts#MissingGlobalSettingsError`<br>`src/settings/index.ts#GithubSettings`<br>`src/settings/types.ts#SandboxSettings`<br>`src/settings/types.ts#SlackAutoReplyMode` | none | `src/test/settings.test.ts` |
| Settings apply | Office | Changes to host settings, made by an authorized Edge caller | Edge | `src/settings/apply.ts#applyConversationSettings`<br>`src/settings/apply.ts#applyGlobalSettings`<br>`src/settings/apply.ts#applyOfficeVisibility`<br>`src/settings/index.ts#setSlackConversationAutoReply`<br>`src/settings/index.ts#updateSkillPatterns`<br>`src/settings/index.ts#createGlobalSettingsFile`<br>`src/settings/types.ts#OnboardLlmChoice` | none | `src/test/settings-apply.test.ts` |
| Conversation log | Office | The office's chat log: platform messages and bot responses appended and read | Edge, Run | `src/office/log.ts#appendOfficeLog`<br>`src/office/log.ts#appendBotResponseLog`<br>`src/office/log.ts#appendMatchingBotChunk`<br>`src/office/log.ts#readOfficeLog`<br>`src/office/types.ts#ConversationLogMessage`<br>`src/office/types.ts#LoggedAttachment`<br>`src/office/types.ts#Attachment`<br>`src/office/types.ts#RunAnswer` | none | `src/test/office-log.test.ts` |
| Submission and control | Run | What an authorized Edge caller submits to Run, the reply port Run answers through, the session the input belongs to, and stop, new, and compact control | Edge | `src/runtime/types.ts#ConversationEvent`<br>`src/runtime/types.ts#ConversationMessage`<br>`src/runtime/types.ts#ConversationContext`<br>`src/runtime/types.ts#ConversationResponder`<br>`src/runtime/types.ts#ReplaceResponseOptions`<br>`src/runtime/types.ts#MessagingBot`<br>`src/runtime/types.ts#MessagingInfo`<br>`src/runtime/types.ts#MessagingEventHandler`<br>`src/runtime/types.ts#RunningSession`<br>`src/runtime/types.ts#HandleCompactCommandOptions`<br>`src/runtime/types.ts#HandleNewCommandOptions`<br>`src/runtime/types.ts#RunnerCacheControl`<br>`src/runtime/types.ts#GlobalRunnerCacheControl`<br>`src/runtime/conversation-input.ts#createConversationEvent`<br>`src/runtime/conversation-input.ts#createConversationMessage`<br>`src/sessions/session-key.ts#deriveSessionKey`<br>`src/sessions/session-key.ts#resolveChatSessionKey`<br>`src/sessions/session-key.ts#makeThreadSessionKey`<br>`src/sessions/session-key.ts#isThreadSessionKey`<br>`src/sessions/session-key.ts#threadSuffixOf`<br>`src/sessions/session-key.ts#conversationIdOf`<br>`src/sessions/session-key.ts#assertSessionKeyBelongsToConversation`<br>`src/sessions/session-key.ts#withScheduledEventSession`<br>`src/sessions/chat-history-sync.ts#registerThreadSession` | `submit(address, cause, input, replyPort) -> acceptance`<br>`control(sessionRef, action)`<br>`inspectSession(sessionRef, range) -> view` | `src/test/adapters-intake.test.ts`<br>`src/test/session-runtime.test.ts`<br>`src/test/session-key.test.ts` |
| Schedule | Run | Scheduled events of one office, edited by an authorized Edge caller | Edge | `src/events/types.ts#EventStore`<br>`src/events/types.ts#EventScheduleSink`<br>`src/events/index.ts#parseEventPayload`<br>`src/events/index.ts#validateEventFilename` | `schedule(office, command)` | `src/test/event-format.test.ts`<br>`src/test/events.test.ts` |
| Turn driver | Pi driver | Executing and compacting one accepted turn; the runner interface Run calls and the run-event sink it emits to. The turn carries input, binding, and model choice, never a store, model catalog, vault, or engine | Run | `src/harness/types.ts#PiAgentWrapper`<br>`src/harness/types.ts#CompactOutcome`<br>`src/harness/types.ts#RunEventPublisher` | `execute(turn, boundTools, emit, abortSignal) -> result`<br>`compact(binding, options) -> outcome` | `src/test/harness-runner.test.ts`<br>`src/test/runner-rollback.test.ts` |
| Transcript | Pi driver | Pi's transcript entries, read by Run; Pi owns their format | Run | `src/sessions/types.ts#SessionEntry` | `inspect(binding, range) -> transcript` | `src/test/office-sessions.test.ts` |
| Enrollment | Vault | A person's own credentials, described, replaced, or forgotten by the DM owner the call is bound to | Edge | none yet | `enroll(boundDMOwner, describe | replace(family, freshInput)) -> status/receipt`<br>`forget(boundDMOwner, familyOrKey) -> removed/absent` | `src/test/vault.test.ts` |
| Selection | Vault | The verified credentials a run's cause permits; empty for an invalid or absent proof | Run | none yet | `select(cause) -> {labels, env, files}` | `src/test/vault.test.ts` |
| Execution leases | Sandbox | Foreground and unattended execution in a container Sandbox chooses, with staging, cleanup, and job handles; unattended takes no credential material | Run | none yet | `foreground(projection, subject?, verifiedMaterial?) -> lease`<br>`unattended(projection) -> officeLease`<br>`officeLease.startJob(command) -> handle`<br>`signalJob(handle, action) -> result` | `src/test/provisioner.test.ts` |
| Deployment config | Infrastructure | Typed configuration read from the environment once, by the config reader, and handed out by the composition root | composition root | none yet | `loadDeploymentConfig() -> typedConfig (composition root only)` | `src/test/env-manifest.test.ts` |
| Env manifest helpers | Infrastructure | The manifest of variables and helpers that take their lookup as input; a call that leaves an ambient default in place is an environment read | Edge, Office, Run, Pi driver, Vault, Sandbox | `src/env-manifest.ts#ENV_MANIFEST`<br>`src/env-manifest.ts#envSummaryLines`<br>`src/env-manifest.ts#noPlatformsMessage`<br>`src/env-manifest.ts#platformIsActive`<br>`src/env-manifest.ts#envReport`<br>`src/env-manifest.ts#envSetReport`<br>`src/env-manifest.ts#resolveLinkListenHost`<br>`src/env-manifest.ts#retiredEnvWarnings` | none | `src/test/env-manifest.test.ts` |
| Safe file I/O | Infrastructure | Reads and writes that do not follow links into agent-writable paths, private atomic writes, and validated JSON reads | Edge, Office, Run, Pi driver, Vault, Sandbox | `src/file-guards.ts#appendFileNoFollow`<br>`src/file-guards.ts#assertStateDirOutsideWorkspace`<br>`src/file-guards.ts#atomicCopyPrivateFile`<br>`src/file-guards.ts#atomicWritePrivateFile`<br>`src/file-guards.ts#ensureDirExists`<br>`src/file-guards.ts#ensurePrivateDirExists`<br>`src/file-guards.ts#parseJsonSchemaValue`<br>`src/file-guards.ts#parseJsonValue`<br>`src/file-guards.ts#pinDirectoryNoFollow`<br>`src/file-guards.ts#readJsonFileIfExists`<br>`src/file-guards.ts#readJsonSchemaFileIfExists`<br>`src/file-guards.ts#readSmallTextFileNoFollowIfExists`<br>`src/file-guards.ts#readTextFileIfExists`<br>`src/file-guards.ts#readTextFileNoFollowIfExists`<br>`src/infrastructure/types.ts#PinnedDirectory` | none | `src/test/file-guards.test.ts` |
| Diagnostics | Infrastructure | Console logging, vendor-neutral errors, spans, metrics, and run attribution | Edge, Office, Run, Pi driver, Vault, Sandbox | `src/log.ts#logAgentRunStart`<br>`src/log.ts#logBackfillChannel`<br>`src/log.ts#logBackfillComplete`<br>`src/log.ts#logBackfillStart`<br>`src/log.ts#logConnected`<br>`src/log.ts#logInfo`<br>`src/log.ts#logResponse`<br>`src/log.ts#logResponseStart`<br>`src/log.ts#logStartup`<br>`src/log.ts#logThinking`<br>`src/log.ts#logToolError`<br>`src/log.ts#logToolStart`<br>`src/log.ts#logToolSuccess`<br>`src/log.ts#logUsageSummary`<br>`src/log.ts#logWarning`<br>`src/observability/index.ts#ObservabilitySpan`<br>`src/observability/index.ts#addLifecycleEvent`<br>`src/observability/index.ts#captureError`<br>`src/observability/index.ts#createRunAttributionAttributes`<br>`src/observability/index.ts#metricAttributes`<br>`src/observability/index.ts#recordCounter`<br>`src/observability/index.ts#recordDiagnosticEvent`<br>`src/observability/index.ts#recordDistribution`<br>`src/observability/index.ts#recordGauge`<br>`src/observability/index.ts#recordJevOutcome`<br>`src/observability/index.ts#reportUserFacingError`<br>`src/observability/index.ts#shutdownObservability`<br>`src/observability/index.ts#startOperationSpan`<br>`src/observability/index.ts#updateActiveSpanAttribution`<br>`src/observability/index.ts#withRunSpan`<br>`src/observability/types.ts#JevCaller` | none | `src/test/log.test.ts`<br>`src/test/observability-index.test.ts` |
| Value guards | Infrastructure | Narrowing of unknown values, error messages, JSON values, and the package version | Edge, Office, Run, Pi driver, Vault, Sandbox | `src/unknown-values.ts#errorMessage`<br>`src/unknown-values.ts#isRecord`<br>`src/unknown-values.ts#toJsonValue`<br>`src/package-version.ts#packageVersion` | none | `src/test/value-guards.test.ts` |

## Allowances

| Allowance | Block | Rule | Expires |
| --- | --- | --- | --- |
| identity-empty | Identity | empty-block | B1 |
