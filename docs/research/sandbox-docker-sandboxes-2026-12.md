# Docker Sandboxes as a local office runtime

Status: proposed experiment; no runtime tests performed.

Tracking: #207. Governing decision: [ADR 0022](../adr/0022-sandbox-contract-not-a-container-engine.md).

## Hypothesis

A local sbx microVM may satisfy the office contract while retaining Pi RemoteExecutionEnv. It is not a Docker-compatible CLI and should not be added to containerEngine(). Keep OCI unchanged. Cloud execution is out of scope.

## Experiment

Use an isolated temporary workspace and synthetic credentials, never a real office vault. Record sbx version, OS, architecture and virtualization prerequisites. Consult the installed CLI help and [official documentation](https://docs.docker.com/sandboxes/) before choosing flags.

1. Provision a local sandbox without launching a vendor agent. Establish whether unattended creation, custom guest paths and read-only mounts are supported.
2. Attempt a non-TTY, bidirectional exec transport to the packaged pi-env daemon. Verify binary transparency, stderr separation, exit status, EOF, cancellation and process cleanup. Reuse Pi Connection and RemoteExecutionEnv rather than implementing tool operations again.
3. Reproduce helper.ts trust guarantees: pin runtime identity, verify mount permissions and executable bytes through a trusted host-side path, retain nonce handshake. Guest-reported checksums are not sufficient. If no trusted verification path exists, stop.
4. Reproduce workspace-launch.ts projections and vault permissions. Test host/guest concurrent writes, file watches, symlinks, private-office denial, read-only public projections and persistence across runtime replacement.
5. Exercise provision, reuse, stopIdle, retain, reconcile and removal. Verify CPU, memory and process-count limits can be inspected and changed while running. Do not silently weaken the contract.
6. Run Pi registerEnvConformance and sandbox acceptance eval on Linux and macOS. Compare cold/warm startup, file-operation latency, command latency, idle memory and disk usage against OCI on the same host.

## Implementation boundary

If all gates pass, extract only the necessary provisioning and transport seams from src/sandbox/container.ts, helper.ts and provisioner.ts. Do not introduce a generic runtime framework or new environment variables in advance. Keep existing OCI configuration and behavior intact.

## Results

| Gate                            | Linux   | macOS   |
| ------------------------------- | ------- | ------- |
| Local provisioning              | Not run | Not run |
| Transport and helper integrity  | Not run | Not run |
| Workspace and vault isolation   | Not run | Not run |
| Resource and lifecycle contract | Not run | Not run |
| Pi conformance and acceptance   | Not run | Not run |

A missing required capability is a negative result, not a reason to relax ADR 0022. No production backend should ship until all gates pass.
