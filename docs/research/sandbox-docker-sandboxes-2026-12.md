# What Mikan can learn from Docker Sandboxes

[Issue #207](https://github.com/geminixiang/mikan/issues/207) · Linux x86-64, 2026-12-18 · CLI v0.57.0 (9d19048e). SBX is an optional research tool. Mikan still uses its open-source OCI path under [ADR 0022](../adr/0022-sandbox-contract-not-a-container-engine.md).

## Reproduce the observations

Use a disposable account and empty workspace. Download the [release archive](https://github.com/docker/sbx-releases/releases/tag/v0.57.0) for the host, verify it against the release digest and place sbx on PATH. The Linux amd64 tarball used here had SHA-256 `115ff8ba8d12d5fab74e82191ca21219acb34f203674c11f6eef71ed745c6089`. We extracted the CLI without installing a service. No account, token, production vault or cloud runtime was used.

```sh
node scripts/sbx-capability-inventory.mjs > /tmp/sbx-current.json
# After collecting a second version, compare the reports with
# node scripts/compare-sbx-capabilities.mjs /tmp/sbx-current.json /tmp/sbx-next.json
node scripts/verify-sbx-kits.mjs
# On a disposable local host with the runtime installed, run
node scripts/verify-sbx-transport.mjs
```

The Kit probe generates a disposable key outside the artifact and deletes it after verification. It exercises local signatures only. OCI provenance and signer identity require independent checks. The first script found version output and 19 help pages (108–532 ms per invocation). Help indicates CLI surface only. Each result below is one wall-clock sample on a shared two-CPU machine, including process startup.

| Probe                                                              |          ms | Observed result                                                                  |
| ------------------------------------------------------------------ | ----------: | -------------------------------------------------------------------------------- |
| v2 mixin, proxy-managed credential and matching network permission |         874 | Exit 0                                                                           |
| Same mixin without network permission                              |        1229 | Exit 0 with a warning about the uncovered injection domain                       |
| Unknown v2 field                                                   |        1222 | Exit 1, rejected by the decoder                                                  |
| Minimal v3 source                                                  |         975 | Exit 1, no builder configured on this load path. Schema validity remains unknown |
| Local signing with an ephemeral P-256 key, then verification       | 1503 / 1077 | Both exited 0                                                                    |
| Verify the same signature after removing the network allowance     |        1307 | Exit 1, invalid signature                                                        |
| Local shell create with one CPU, 1024m and a temporary workspace   |        1252 | Login required                                                                   |
| Cleanup by random name                                             |         881 | Login required too. The probe now preserves both errors                          |

Offline validation skips daemon source and signature policies. The warning does not demonstrate a network connection or secret delivery. The [Linux installation requirements](https://docs.docker.com/sandboxes-cli/install/) include KVM for local execution. This host has no /dev/kvm. No macOS host was available. Guest exec, restart, storage, filtering and credential delivery remain unmeasured on SBX.

## macOS microVM observations

Apple silicon MacBook Air, macOS 27.0, local CLI and daemon v0.57.0 (`9d19048e`). The official macOS archive matched release SHA-256 `5db7df0d8d98ffe55ed8538c2351c73fa9fa7a941fced58e94325e7f2b109954`. The capability probe reported all 19 help pages. The offline Kit tests reproduced the Linux results, including the uncovered credential destination warning and rejected signature after a permission change. Individual Kit commands took 124–206 ms in one run.

The local network policy was initialized to deny-all. Both runs used a shell workload, temporary fixture mounts, skills off, and an empty static MCP set. The transport script passed binary input/output, exit 23, separate stderr, host/guest writes, JSON inspection, and stop/resume. Create took 28.9 s, inspect 286 ms, stop 780 ms, and removal 1.27 s.

A second create took 6.14 s. Inspection reported one CPU, `1024m`, and an empty static MCP set. The guest observed one online CPU and `MemTotal` of 1,012,976 kB. Writing to the read-only projection failed with EROFS. A sibling host fixture outside both mounts was absent in the guest. The writable host marker and a guest-only file survived stop and exec-triggered restart, which took 2.14 s. An outbound HTTPS request to `example.com` returned 403 under deny-all. Both sandboxes were removed after their probes. These samples include CLI overhead and do not establish a memory pressure limit or a timing distribution.

The OCI resume path now runs the same mount access probe as container creation. The regression covers mount access becoming unavailable across stop/start, cleanup, and a successful retry.

Additional probes on the same host and version:

- **Cancellation.** A guest command wrote a start marker, slept for six seconds, and then wrote a completion marker. Sending SIGTERM to the host `sbx exec` process after observing the start marker returned `context canceled`. The guest still wrote the completion marker. The policy log for this sandbox also attributed the HTTPS 403 to default deny.
- **Mixin composition.** The deprecated `sbx kit add` rejected a v2 local mixin on the v3 shell kit in 687 ms. Building a v3 mixin from local source stopped before creation with Docker CLI rejecting `-f`. This host's Docker CLI did not have the Buildx subcommand. Successful v3 composition and retention across workload replacement remain unverified.
- **MCP Gateway.** A local stdio fixture was registered and `sbx mcp load` reported success when targeting a shell sandbox created with an empty static set. The probe stopped at that response, so effective tool visibility and invocation remain unverified.
- **Credential proxy.** A sandbox-scoped synthetic custom secret targeted a loopback fixture via `host.docker.internal`, with a sandbox-scoped network allow and a temporary localhost-only plaintext setting. The bound and unbound header requests both returned 403. Successful injection remains unverified. The sandbox and setting override were removed.

- **Workspace isolation and recreation.** Two shell sandboxes with separate sibling workspace mounts each read their own fixture. Neither saw the other workspace, and the second did not see the first sandbox's guest scratch file. Removing and recreating the first sandbox under the same name preserved its host fixture and discarded its guest scratch. This probe did not attach a kit-owned retained volume.

## Decisions for Mikan

| Documented SBX behavior                                                                                                                                                                                                                                                                                                                                              | Consequence for Mikan                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Workloads and mixins](https://docs.docker.com/learn/content/customize-your-sandbox-with-kits/) can combine files, startup actions, domains and credential requests. [Source restrictions](https://docs.docker.com/sandboxes-cli/use-kits/), [signature verification and SLSA provenance](https://docs.docker.com/reference/cli/sbx/kit/) answer separate questions. | Review authority separately from executable provenance. Keep the OCI image, pinned helper bytes and Office projection separate. Avoid a second manifest interpreter. A trusted image cannot authorize a sender.                                                                                           |
| [Credential declarations](https://docs.docker.com/sandboxes/kits/author/capabilities/) describe service, domain and header injection. [Network access](https://docs.docker.com/sandboxes/network-access/) can be constrained by higher-level policy.                                                                                                                 | Keep GitHub credentials on the host. The verified DM, current grant, route, instance and exact network endpoint must agree before forwarding. Reject trailing fields in the engine observation. A per-office bridge alone does not restrict internet destinations.                                        |
| [MCP gateway](https://docs.docker.com/ai/sandboxes/mcp-gateway/) connects remote services or packaged servers and can substitute secrets in headers.                                                                                                                                                                                                                 | An MCP tool can exercise upstream authority even when the guest cannot see the key. Keep team integrations separate from personal sender grants under [ADR 0037](../adr/0037-credentials-follow-the-sender.md). Do not propagate personal credentials to jobs or infer approval from server registration. |
| [Lifecycle and storage](https://docs.docker.com/sandboxes/kits/author/capabilities/) distinguish installation, each boot, durable owner-scoped volumes and scratch space.                                                                                                                                                                                            | Office files and sessions survive replacement independently of container state. A name or read-only projection cannot establish ownership. On restart require a local writable office and reject mixed writable roots. Keep explicit cleanup for mountless containers.                                    |
| [Inspection](https://docs.docker.com/reference/cli/sbx/inspect/) reports runtime state. Configuration and live attachments can differ.                                                                                                                                                                                                                               | Parse bind metadata once per inspection. Compare source, destination and mode without relying on engine option ordering. Check live network membership before managed reuse or exec. Refuse unexpected attachments without detaching another resource. Keep bridge ownership and helper integrity checks. |
| A local microVM and an OCI container have different isolation boundaries. [Resource declarations](https://docs.docker.com/sandboxes/kits/author/capabilities/) have version-specific support.                                                                                                                                                                        | Share dropped capabilities, no-new-privileges and a 1024 PID request across foreground, job and startup probes. Keep job networking disabled. Verify effective limits independently of launch arguments.                                                                                                  |

## OCI controls and open gates

With Docker Engine 29.9.2 rootless, a disposable Alpine container showed CapEff zero and NoNewPrivs 1. Inspect reported PidsLimit 1024, but /sys/fs/cgroup/pids.max was max (cgroup v2, driver none). A configured limit is insufficient evidence of enforcement. Container UID 0 mapped to host UID 2000 while the checkout owner was 1000. Mikan correctly refused inaccessible office mounts. Do not grant broader office access to make this test pass.

Run `npm test -- src/test/provisioner.test.ts src/test/container-provisioner-engine.test.ts src/test/egress-provisioning.test.ts` with the CI images present. The live second-bridge test passed on Docker. It executes a harmless command, adds an extra bridge, expects refusal, disconnects it and verifies recovery.

On a signed-in, disposable Linux or macOS SBX host, the transport probe checks binary stdin/stdout, exit 23, separate stderr, shared files, JSON inspection and stop/resume. Follow up with cancellation, process cleanup, read-only projections, symlink and cross-office denial, effective resource limits and Pi conformance. Verify helper bytes outside the guest before trusting a nonce handshake. Keep results separate by host and version. No SBX backend or new operator setting is proposed.

### Engine-specific inspection evidence

[Baseline PR CI](https://github.com/geminixiang/mikan/actions/runs/50338197855) passed Docker but refused helpers on Podman and nerdctl. Both reconstruct a drop list from the OCI bounding set. Comparing only the literal ALL option loses that information.

- [Podman 5.7](https://github.com/containers/podman/blob/v5.7.0/libpod/container_inspect.go) exposes BoundingCaps and EffectiveCaps. Require both to be explicitly empty (including serialized nil slices). A missing field is ambiguous.
- [nerdctl 2.3.1](https://github.com/containerd/nerdctl/blob/v2.3.1/pkg/inspecttypes/dockercompat/dockercompat.go) emits synthetic network names, omits the driver and reconstructs capabilities. Query just the five capability counts from the native OCI spec by pinned ID. Check the [native CNI configuration](https://github.com/containerd/nerdctl/blob/v2.3.1/pkg/netutil/netutil.go) against the observed bridge ID, name and first plugin. Require the exact network ID alongside the single synthetic interface. This version has no network connect/disconnect command, so the live second-bridge scenario targets engines with those verbs. The fixture tests exercise mismatched network IDs and missing or conflicting capability evidence.
- In the local Docker run, six provisioning or egress cases stopped at inaccessible workspace mounts. A seventh job case never observed its release marker before timeout. Extended timeouts did not resolve them. The helper bootstrap suite passed with temporary read/execute access for the mapped UID on the packaged helper only. Access was restored after the probe. Re-run the engine matrix with an aligned UID and delegated cgroups before treating these as passing locally.
