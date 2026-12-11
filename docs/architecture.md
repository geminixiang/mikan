<!-- Generated from architecture.toml by `npm run architecture`; edit that file, not this one. -->

# Architecture

Each production file belongs to one block, and each block is the sole owner of its concepts.
An arrow points from a consumer to the owner whose contract it uses, labelled with the concepts.
Only `src/main.ts` may wire concrete implementations across blocks.
Every product block may use Infrastructure's contract; Infrastructure uses no product block.

```mermaid
flowchart LR
  edge[Edge]
  identity[Identity]
  office[Office]
  run[Run]
  pi[Pi driver]
  vault[Vault]
  sandbox[Sandbox]
  edge -->|Conversation submission and reply port, Session routing, Scheduled event records| run
  edge -->|no contract yet| identity
  edge -->|Credential store| vault
  edge -->|Conversation address, Office and workspace projection, Conversation log, Host settings| office
  run -->|no contract yet| identity
  run -->|Conversation address, Office and workspace projection, Conversation log, Host settings| office
  run -->|Credential store| vault
  run -->|Execution plan| sandbox
  run -->|Turn driver, Session transcript| pi
  vault -->|no contract yet| identity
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

| Concept | Owner | Meaning | Consumers | Contract | Tests |
| --- | --- | --- | --- | --- | --- |
| Safe file I/O | Infrastructure | Reads and writes that do not follow links into agent-writable paths, private atomic writes, and validated JSON reads | Edge, Office, Run, Pi driver, Vault, Sandbox | `src/file-guards.ts#appendFileNoFollow`<br>`src/file-guards.ts#assertStateDirOutsideWorkspace`<br>`src/file-guards.ts#atomicCopyPrivateFile`<br>`src/file-guards.ts#atomicWritePrivateFile`<br>`src/file-guards.ts#ensureDirExists`<br>`src/file-guards.ts#ensurePrivateDirExists`<br>`src/file-guards.ts#parseJsonSchemaValue`<br>`src/file-guards.ts#parseJsonValue`<br>`src/file-guards.ts#pinDirectoryNoFollow`<br>`src/file-guards.ts#readJsonFileIfExists`<br>`src/file-guards.ts#readJsonSchemaFileIfExists`<br>`src/file-guards.ts#readSmallTextFileNoFollowIfExists`<br>`src/file-guards.ts#readTextFileIfExists`<br>`src/file-guards.ts#readTextFileNoFollowIfExists`<br>`src/infrastructure/types.ts#PinnedDirectory` | `src/test/file-guards.test.ts` |
| Deployment environment | Infrastructure | The manifest of environment variables mikan reads and the only reader of them | Edge, Office, Run, Pi driver, Vault, Sandbox | `src/env-manifest.ts#ENV_MANIFEST`<br>`src/env-manifest.ts#envReport`<br>`src/env-manifest.ts#envSetReport`<br>`src/env-manifest.ts#envSummaryLines`<br>`src/env-manifest.ts#noPlatformsMessage`<br>`src/env-manifest.ts#platformIsActive`<br>`src/env-manifest.ts#readEnv`<br>`src/env-manifest.ts#readStandardEnv`<br>`src/env-manifest.ts#resolveLinkBaseUrl`<br>`src/env-manifest.ts#resolveLinkListenHost`<br>`src/env-manifest.ts#retiredEnvWarnings` | `src/test/env-manifest.test.ts` |
| Diagnostics | Infrastructure | Console logging, vendor-neutral errors, spans, metrics, and run attribution | Edge, Office, Run, Pi driver, Vault, Sandbox | `src/log.ts#logAgentRunStart`<br>`src/log.ts#logBackfillChannel`<br>`src/log.ts#logBackfillComplete`<br>`src/log.ts#logBackfillStart`<br>`src/log.ts#logConnected`<br>`src/log.ts#logInfo`<br>`src/log.ts#logResponse`<br>`src/log.ts#logResponseStart`<br>`src/log.ts#logStartup`<br>`src/log.ts#logThinking`<br>`src/log.ts#logToolError`<br>`src/log.ts#logToolStart`<br>`src/log.ts#logToolSuccess`<br>`src/log.ts#logUsageSummary`<br>`src/log.ts#logWarning`<br>`src/observability/index.ts#ObservabilitySpan`<br>`src/observability/index.ts#addLifecycleEvent`<br>`src/observability/index.ts#captureError`<br>`src/observability/index.ts#createRunAttributionAttributes`<br>`src/observability/index.ts#metricAttributes`<br>`src/observability/index.ts#recordCounter`<br>`src/observability/index.ts#recordDiagnosticEvent`<br>`src/observability/index.ts#recordDistribution`<br>`src/observability/index.ts#recordGauge`<br>`src/observability/index.ts#recordJevOutcome`<br>`src/observability/index.ts#reportUserFacingError`<br>`src/observability/index.ts#shutdownObservability`<br>`src/observability/index.ts#startOperationSpan`<br>`src/observability/index.ts#updateActiveSpanAttribution`<br>`src/observability/index.ts#withRunSpan`<br>`src/observability/types.ts#JevCaller` | `src/test/log.test.ts`<br>`src/test/observability-index.test.ts` |
| Value guards | Infrastructure | Narrowing of unknown values, error messages, JSON values, and the package version | Edge, Office, Run, Pi driver, Vault, Sandbox | `src/unknown-values.ts#errorMessage`<br>`src/unknown-values.ts#isRecord`<br>`src/unknown-values.ts#toJsonValue`<br>`src/package-version.ts#packageVersion` | `src/test/value-guards.test.ts` |
| Conversation address | Office | A platform and its raw conversation ID, the office key hashed from them, and the conversation kind | Edge, Run | `src/office/types.ts#OfficeAddress`<br>`src/office/types.ts#OfficeKey`<br>`src/office/types.ts#PlatformName`<br>`src/office/types.ts#ConversationKind`<br>`src/office/index.ts#createOfficeAddress`<br>`src/office/index.ts#officeKey`<br>`src/office/index.ts#sameOffice`<br>`src/office/index.ts#assertPlatformName`<br>`src/office/index.ts#isOfficeKey` | `src/test/office-address.test.ts` |
| Office and workspace projection | Office | Where a conversation's files live, the registry of offices, and the view of them a run's sandbox gets | Edge, Run | `src/office/types.ts#Workspace`<br>`src/office/types.ts#Office`<br>`src/office/types.ts#WorkspaceProjection`<br>`src/office/index.ts#createWorkspace`<br>`src/office/index.ts#listRegisteredOffices`<br>`src/office/projection.ts#resolveWorkspaceProjection` | `src/test/office-layout.test.ts`<br>`src/test/office-registry.test.ts`<br>`src/test/office-visibility.test.ts` |
| Conversation log | Office | The office's log of platform messages and bot responses, appended and read through Office | Edge, Run | `src/office/types.ts#ConversationLogMessage`<br>`src/office/types.ts#LoggedAttachment`<br>`src/office/types.ts#Attachment`<br>`src/office/types.ts#RunAnswer`<br>`src/office/log.ts#appendOfficeLog`<br>`src/office/log.ts#appendBotResponseLog`<br>`src/office/log.ts#appendMatchingBotChunk`<br>`src/office/log.ts#readOfficeLog` | `src/test/office-log.test.ts` |
| Host settings | Office | Global and per-conversation settings on the host: read as typed values, changed through apply and update calls | Edge, Run | `src/settings/types.ts#SandboxSettings`<br>`src/settings/types.ts#SlackAutoReplyMode`<br>`src/settings/types.ts#OnboardLlmChoice`<br>`src/settings/index.ts#GithubSettings`<br>`src/settings/index.ts#MissingGlobalSettingsError`<br>`src/settings/index.ts#loadGlobalSettings`<br>`src/settings/index.ts#resolveConversationSettings`<br>`src/settings/index.ts#loadGithubSettings`<br>`src/settings/index.ts#createGlobalSettingsFile`<br>`src/settings/index.ts#findUnusedSettings`<br>`src/settings/index.ts#loadOfficeVisibilityOverride`<br>`src/settings/index.ts#setSlackConversationAutoReply`<br>`src/settings/index.ts#slackConversationAutoReplyMode`<br>`src/settings/index.ts#loadSkillPatterns`<br>`src/settings/index.ts#updateSkillPatterns`<br>`src/settings/index.ts#loadScopeMcpServers`<br>`src/settings/apply.ts#applyConversationSettings`<br>`src/settings/apply.ts#applyGlobalSettings`<br>`src/settings/apply.ts#applyOfficeVisibility` | `src/test/settings.test.ts`<br>`src/test/settings-apply.test.ts` |
| Conversation submission and reply port | Run | What Edge submits to Run (events and messages for an office) and the ports Run answers through (responder, messaging bot, platform info) | Edge | `src/runtime/types.ts#ConversationEvent`<br>`src/runtime/types.ts#ConversationMessage`<br>`src/runtime/types.ts#ConversationContext`<br>`src/runtime/types.ts#ConversationResponder`<br>`src/runtime/types.ts#ReplaceResponseOptions`<br>`src/runtime/types.ts#MessagingBot`<br>`src/runtime/types.ts#MessagingInfo`<br>`src/runtime/types.ts#MessagingEventHandler`<br>`src/runtime/types.ts#RunningSession`<br>`src/runtime/types.ts#HandleCompactCommandOptions`<br>`src/runtime/types.ts#HandleNewCommandOptions`<br>`src/runtime/types.ts#RunnerCacheControl`<br>`src/runtime/types.ts#GlobalRunnerCacheControl`<br>`src/runtime/conversation-input.ts#createConversationEvent`<br>`src/runtime/conversation-input.ts#createConversationMessage` | `src/test/adapters-intake.test.ts`<br>`src/test/session-runtime.test.ts` |
| Session routing | Run | Which session of an office a platform message belongs to: session keys, thread suffixes, and thread registration | Edge | `src/sessions/session-key.ts#deriveSessionKey`<br>`src/sessions/session-key.ts#resolveChatSessionKey`<br>`src/sessions/session-key.ts#makeThreadSessionKey`<br>`src/sessions/session-key.ts#isThreadSessionKey`<br>`src/sessions/session-key.ts#threadSuffixOf`<br>`src/sessions/session-key.ts#conversationIdOf`<br>`src/sessions/session-key.ts#assertSessionKeyBelongsToConversation`<br>`src/sessions/session-key.ts#withScheduledEventSession`<br>`src/sessions/chat-history-sync.ts#registerThreadSession` | `src/test/session-key.test.ts`<br>`src/test/chat-history-sync.test.ts` |
| Scheduled event records | Run | The record format of scheduled events and the store interface Edge edits them through | Edge | `src/events/types.ts#EventStore`<br>`src/events/types.ts#EventScheduleSink`<br>`src/events/index.ts#parseEventPayload`<br>`src/events/index.ts#validateEventFilename` | `src/test/event-format.test.ts`<br>`src/test/events.test.ts` |
| Turn driver | Pi driver | Executing one accepted turn with Pi: the runner interface Run calls, its options, compaction, models, MCP server shape, and run events | Run | `src/harness/types.ts#PiAgentWrapper`<br>`src/harness/types.ts#CompactOutcome`<br>`src/harness/types.ts#CreateRunnerOptions`<br>`src/harness/types.ts#RunEventPublisher`<br>`src/harness/types.ts#McpServerConfig`<br>`src/harness/models.ts#MikanModels` | `src/test/harness-runner.test.ts`<br>`src/test/runner-rollback.test.ts` |
| Session transcript | Pi driver | Pi's transcript entries, which Run reads but whose format Pi owns | Run | `src/sessions/types.ts#SessionEntry`<br>`src/sessions/types.ts#ImportedSessionEntry` | `src/test/office-sessions.test.ts` |
| Execution plan | Sandbox | The container, its mounts, and its resource key that Run hands to the sandbox | Run | `src/sandbox/types.ts#ExecutionPlan`<br>`src/sandbox/types.ts#ContainerMount` | `src/test/execution-resolver.test.ts`<br>`src/test/provisioner.test.ts` |
| Credential store | Vault | The vault interface through which credentials are stored and resolved | Edge, Run | `src/vault/types.ts#VaultManager` | `src/test/vault.test.ts` |

## Allowances

| Allowance | Block | Rule | Expires |
| --- | --- | --- | --- |
| identity-empty | Identity | empty-block | B1 |
