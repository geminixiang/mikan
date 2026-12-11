# src/settings

Block: **Office**. Ownership, contracts, and allowed consumers are in [docs/architecture.md](../../docs/architecture.md); this file covers local use only.

## Local use

- `index.ts` reads settings: `loadGlobalSettings` (global, required `llm.*`), `resolveConversationSettings` (global merged with the conversation's host-only file at `conversationSettingsPath`), and the narrower readers (`loadGithubSettings`, `loadSkillPatterns`, `loadScopeMcpServers`, `loadOfficeVisibilityOverride`).
- `apply.ts` changes settings that live runners cache: `applyGlobalSettings`, `applyConversationSettings`, `applyOfficeVisibility`. Use these, not a direct file write, when a running process must see the change.
- `findUnusedSettings` lists keys a settings file holds that the schema does not read; startup logs them.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/settings.test.ts src/test/settings-apply.test.ts`.
