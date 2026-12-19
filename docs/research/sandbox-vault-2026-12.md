# What Mikan can learn from the SBX credential broker

[Issue #207](https://github.com/geminixiang/mikan/issues/207) · Companion to the [macOS microVM study](sandbox-docker-sandboxes-2026-12.md).

## Separate credential storage, approval, and use

SBX keeps local secrets in the host credential store and records kit approvals separately by service, authentication mechanism, and allowed destination. Registry pulls, workload requests, and MCP connections have different credential scopes. Its proxy can resolve a stored value or an external source and attach it to a request. Where the OS keychain is unavailable, some installations use private files. That fallback matters when comparing headless self-hosting. [Storage and scope](https://docs.docker.com/sandboxes/credentials/storage/) · [Kit approvals](https://docs.docker.com/sandboxes-cli/configuration/credentials/kit-approval/) · [Injection](https://docs.docker.com/sandboxes/credentials/injection/)

Mikan already separates permission from credential delivery. `src/vault/personal-kernel.ts` stores authenticated, generation-bound connection records and tracks leases. The owner MCP path selects confirmed connections for the owner, and the GitHub Computer path rechecks the connection identity and reads the current confirmed grant before binding it. The Vault database enforces private filesystem access. The personal authority rules come from [ADR 0037](../adr/0037-credentials-follow-the-sender.md), and the current implementation is indexed in [Vault's README](../../src/vault/README.md).

| SBX design                                                                              | Consequence for Mikan                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Separate operator approval from the stored value.                                       | Keep connection identity and confirmation independent of the execution route. When adding a service, bind approval to the owner, service, current grant, operation, and destination the adapter can actually enforce.       |
| Resolve credentials on the host and inject only on matching requests.                   | Preserve GitHub's host broker. For additional services, start with the narrowest existing OpenConnector or MCP operation and use a synthetic upstream to verify exact route and revocation behavior.                        |
| Store platform secrets behind an OS backend or resolve an external reference on demand. | Keep provider retrieval in OpenConnector or another explicit host-owned integration. Measure expiry, refresh failure and revocation before adding a local keychain backend or executing a host command to resolve a secret. |
| Inspect which authority is configured independently of secret values.                   | Report the confirmed connection, lease state and denied reason without exposing headers or provider values. Treat local revocation and provider-side token invalidation as separate observable outcomes.                    |
| Allow a local service secret to be global by default, with a sandbox-specific override. | Preserve Mikan's sender-only authorization. A sandbox selector cannot replace proof of the current sender, and team integrations already have a separate integration surface.                                               |

## Local experiment: live rotation and removal

Apple silicon macOS, SBX CLI and daemon v0.57.0 (`9d19048e`). Two running disposable shell sandboxes had distinct empty workspaces. Each had a sandbox-scoped allow for the same temporary loopback server. A temporary localhost-only plaintext allowance made the local fixture reachable through the credential proxy. Only the first sandbox had a custom secret bound to `localhost` and `X-Fixture`. The guest used the same placeholder and HTTP request throughout. The fixture returned 204 for the first synthetic value, 202 for the replacement, and 401 otherwise.

| Step                                                  | HTTP status | Observation                                                                |
| ----------------------------------------------------- | ----------- | -------------------------------------------------------------------------- |
| First sandbox, initial value                          | 204         | The fixture received the initial synthetic value.                          |
| Sibling, identical placeholder and network permission | 401         | The sibling did not receive either synthetic value.                        |
| First sandbox, after replacement in the host store    | 202         | The existing sandbox used the replacement without restart.                 |
| First sandbox, after removing the scoped secret       | 401         | The subsequent request reached the fixture without either synthetic value. |

The procedure exercised new requests after each CLI operation completed, using disposable values and a loopback server. It did not time refresh propagation, exercise requests already in flight, or revoke a token at an external provider. The test removed the scoped secret, both sandboxes, the fixture, and the temporary plaintext override.

## Removing a secret during an upstream request

On the same macOS and SBX versions, a loopback fixture held an authenticated request open after observing the injected synthetic header. While that request was pending, the host removed the sandbox-scoped secret and issued a fresh request from the same sandbox. The fresh request returned 401. Releasing the original request then produced its authenticated 204 response. The server provided an explicit arrival and release barrier, so the order did not depend on guessing proxy timing.

This distinguishes blocking future delivery from canceling a request that has already reached the provider. In Mikan, the GitHub egress regression now covers that distinction on the local side: forgetting the grant aborts the transport signal, prevents another upstream send, and reports an already submitted write as having an unknown outcome. A transport abort cannot establish whether the provider applied a write. The SBX probe used disposable credentials and removed its sandbox and temporary plaintext override.

## Next comparisons

- Measure concurrent requests during rotation and expiry of a failing dynamic source.
- Exercise authenticated MCP tool calls before and after removing the associated connection, including an already-open client and a sibling owner. Distinguish stopping delivery, aborting in-flight work, and provider confirmation.
- Compare which diagnostics let an operator distinguish a missing connection, expired or revoked lease, and upstream denial without opening stored material. Use synthetic fixture responses as the oracle.
