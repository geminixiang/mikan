# src/cli

## Contracts

- `main.ts` is the composition root, not the owner of subsystem behavior: it refuses to start while a State migration is pending, and starts the event and job watchers only after the platform bots (`src/events/README.md`).
- Graceful shutdown (`process-lifecycle.ts`) is single-flight and ordered: close platform and Web intake and stop the event watcher, give accepted adapter work up to 30 seconds to drain, close the Conversation runtime, then flush telemetry.
