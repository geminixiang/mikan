# src/sandbox

Block: **Sandbox**. Ownership, contracts, and allowed consumers are in [docs/architecture.md](../../docs/architecture.md); this file covers local use only.

## Local use

- `provisioner.ts`: `DockerContainerManager` creates, starts, stops, and replaces an office's container (`provision`, `stopIdle`, `reconcile`, `exec`, `retain`).
- `container.ts`: `createContainerExecutionEnv` returns the Pi `ExecutionEnv` for a container.
- `engine.ts`: `containerEngine()` is the detected engine (`nerdctl`, `podman`, or `docker`), or `CONTAINER_ENGINE`.
- `registry.ts`: `parseSandboxArg` reads `--sandbox`; `layout.ts`: guest paths; `desktop.ts`: `OfficeDesktop`.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/provisioner.test.ts src/test/container-execution-env.test.ts src/test/sandbox.test.ts`; `src/test/container-provisioner-engine.test.ts` runs against a real engine when one is available.
