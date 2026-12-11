# src/observability

Block: **Infrastructure**. Ownership, contracts, and allowed consumers are in [docs/architecture.md](../../docs/architecture.md); this file covers local use only.

## Local use

- `index.ts` is the vendor-neutral API: `captureError`, `reportUserFacingError`, `withRunSpan`, `startOperationSpan`, the `record*` metrics, and `shutdownObservability`. Call these, not `otel.ts` or `sentry.ts`.
- `instrument.ts` is imported first by `src/main.ts` to start the exporters configured in the environment.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/observability-index.test.ts src/test/observability-otel.test.ts`.
