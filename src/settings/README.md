# src/settings

## State directory

The global file is found through the caller's state dir: `office.workspace.stateDir` for office readers, an explicit `stateDir` argument for global-only readers and writers. Only the CLI uses `~/.mikan` (`stateDirPath` in `src/cli/arg-grammar.ts`). Pass `office.workspace.stateDir`, not `office.stateDir`, which is the office's own state directory.

## Scope rules

- Office settings override global settings key by key; `mcpServers` merges per entry, and an office entry with `disabled: true` suppresses an inherited MCP server.
- Office settings live at `conversationSettingsPath(office)` under the state dir, never inside the office's workspace directory, so sandboxed code cannot edit its own policy.
- Slack auto-reply is `slack.autoReply` (`on` or `jev`; absent is off) in the office's settings file, read and written only by `slackConversationAutoReplyMode` and `setSlackConversationAutoReply`.
- Office visibility (`office.visibility`) has its own reader and writer rather than flowing through `AgentConfig`: it is a projection input (`src/office/projection.ts`), not an agent setting.
