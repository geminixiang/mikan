# src/harness

Block: **Pi driver, except `execution-resolver.ts`, which is Run**. Ownership, contracts, and allowed consumers are in [docs/architecture.md](../../docs/architecture.md); this file covers local use only.

## Local use

- `runner.ts`: `createRunner` builds the `PiAgentWrapper` that runs one turn; `session.ts` is the Pi session wrapper; `prompt.ts` builds the system prompt; `presenter.ts` and `run-events.ts` turn session events into responder operations and `RunEvent`s.
- `models.ts`: `MikanModels`, the model catalog from `models.json`; `mcp.ts` and `open-connector.ts` load MCP tools; `jev.ts`: `evaluateWithJev`.
- `execution-resolver.ts` (Run): `ActorExecutionResolver` resolves a run's projection, execution environment, and the sender's verified credentials.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/harness-*.test.ts src/test/agent-*.test.ts src/test/execution-resolver.test.ts`.
