# src/sandbox

## Helper bootstrap

Managed containers mount the host pi-env package binaries read-only. Older managed containers are replaced at provisioning; pre-existing containers without the mount fail closed. On every connection, Sandbox pins the engine instance ID, verifies the mount and hashes the executable copied by the engine (not by a guest checksum tool). A pi-env upgrade must update the two Linux SHA-256 pins.

pi-env 1.8 accepts its stdout synchronization marker only in argv. Sandbox passes an empty public marker there. Its custom transport sends the 128-bit connection nonce on stdin as eight numbered, 16-bit pieces in pi-env protocol v1 `hello` request IDs. Only after all eight results match does it release the stream to Pi. Replace this prelude when upstream supports a stdin bootstrap. A successful exchange confirms the stream; the engine mount and content hash establish executable identity.

## Local use

- `provisioner.ts`: `DockerContainerManager` creates, starts, stops, and replaces an office's container (`provision`, `stopIdle`, `reconcile`, `exec`, `retain`).
- `container.ts`: `createContainerExecutionEnv` returns the Pi `ExecutionEnv` for a container.
- `engine.ts`: `containerEngine()` is the detected engine (`nerdctl`, `podman`, or `docker`), or `CONTAINER_ENGINE`.
- `installer.ts`: `startInstaller` runs the disposable container of [ADR 0052](../../docs/adr/0052-approved-private-install.md); `install-relay.ts` serves its one approved host. `DockerContainerManager.installer` gives it its own bridge and `reconcile` removes leftovers.
- `registry.ts`: `parseSandboxArg` reads `--sandbox`; `layout.ts`: guest paths; `desktop.ts`: `OfficeDesktop`.
- Tests: `npx vitest --run --config .config/vitest.config.ts src/test/provisioner.test.ts src/test/container-execution-env.test.ts src/test/sandbox.test.ts`; `src/test/container-provisioner-engine.test.ts` runs against a real engine when one is available.
