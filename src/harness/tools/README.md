# src/harness/tools

## Local use

- `index.ts`: `createMikanTools` assembles the run's tools; one file per tool.
- Every tool schema needs a required `label` parameter; `src/test/tool-label-contract.test.ts` enforces it.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/tool-label-contract.test.ts src/test/sandbox-tools.test.ts src/test/event-tool.test.ts src/test/bash-background-tool.test.ts`.
