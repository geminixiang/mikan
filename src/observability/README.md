# src/observability

## Local use

- `index.ts` is the vendor-neutral API: `captureError`, `reportUserFacingError`, `withRunSpan`, `startOperationSpan`, the `record*` metrics, and `shutdownObservability`. Call these, not `otel.ts` or `sentry.ts`.
- `src/main.ts` imports `instrument.ts` first. It loads the CLI startup plan before initializing providers so daemon `--env-file` settings apply before `index.ts` takes a tracer or meter. Existing environment values win; other commands do not load the file.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/observability-index.test.ts src/test/observability-otel.test.ts`.
