# Pi 1.5.2 to 1.8.0

Date: 2026-12-04. mikan pinned every Pi package at 1.5.2 while Pi reached 1.8.0 (1.6.0 on 2026-11-20, 1.6.1, 1.7.0, 1.8.0 on 2026-12-03). The upgrade is the precondition for handing MCP exposure and image fitting to Pi.

## Breaking changes that reach mikan

Found by bumping the six packages and running the typecheck (5 errors), then reading every changelog section after 1.5.2.

| Change (pi-durable)                                                                                                         | mikan code                                                               | Fix                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Code-mode namespaces come from `Extension.namespace`; `CodemodeToolOptions.namespaces` and its `prefix` are removed (1.6.0) | `installRunTools` passed one namespace per MCP server with a name prefix | One extension per MCP server, named `<conversation extension>/mcp/<server>`, with `namespace` and that server's tools; the conversation's extension keeps the other tools |
| `beforeCompact` results are tagged: `{ kind: "decline" }` (1.7.0)                                                           | `MikanAgentSession.beforeCompact`                                        | Return the tagged form                                                                                                                                                    |
| `execute()` may return a tagged `ToolPark` (1.7.0)                                                                          | `withSecretRedaction` read the result as a `ToolExecutionResult`         | Pass a park through unchanged                                                                                                                                             |
| `ToolExecutionApi` gains `wake`, `checkpoint`, `readSignal` (1.7.0)                                                         | Test tool API                                                            | Fill them in                                                                                                                                                              |
| `SqliteStorage` stores indexed strings as plain text and migrates existing rows to schema version 3 (1.8.0)                 | Every office `sessions.db`                                               | One-way at first open; measured on a copy of production below                                                                                                             |

Not reached by mikan: `FileSystem.flushDir` (mikan implements no `FileSystem`), tagged `Wrap` (mikan builds wraps with `wrapTool`), `onYield`, `admit`, `SignalState`, `CommitResult`, `HookTask` rename. pi-mcp, pi-env, pi-schema, and chord changes after 1.5.2 compile unchanged.

## Verification

- Typecheck and the full suite (1,953 tests) pass on the branch.
- Production storage: all 189 office `sessions.db` files (2.2 GB) copied with SQLite's backup API on the production host and opened with pi-durable 1.8.0. None failed; every table kept its row count; `integrity_check` passed; `durable_schema.version` went from 1 to 3. The slowest open took 215 ms (a 70 MB file). The copies were deleted afterwards.

## Follow-ups this enables

- MCP: the `mcp_servers` prompt section and mikan's own exposure modes repeat what the code-mode section now lists per namespace; `mcp-result.ts` repeats pi-mcp's `limitMcpContent`.
- Images: pi-durable's `createFitImagesExtension` fits every tool's images, which mikan's `read` resizing does for one tool.
