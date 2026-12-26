# GAR without a new service: the control arm

**Reuse the DM control plane; pilot the data path only.** No new infrastructure means the existing daemon, OC and running computers, not zero new code or an unmodified OC binary. Keep the OC-backed release gate. No shared identity, guest credential helper, new identity store or replacement sandbox. Static review of [Mikan 8b401630, manifest 2.0.0-beta.5, MIT][manifest] via `git show`; no tests rerun. OC 2e07b9fe is the reported lab comparator, not a dependency or license reviewed here.

## What survives (source, not GAR evidence)

- **Admission and consent.** [Live receipt][receipt] ties the projection to its journal; [admission tests][admit] require an active own-DM and recheck the original native peer. Reuse [signed consent storage][consent] and owner confirmation, not a Slack ID supplied by the guest. [ADR 0047][personal] explicitly excludes package authentication. Add a distinct confirmed Google binding and verify exact ID, scope, alias and principal, not merely app-list status. [Binding generations][binding] and [dispatch guards][computer] are patterns, not generic APIs: recheck after mint, before each dispatch and on retries; abort stale grants even on same-owner reconnect.
- **Isolation and bytes.** [ADR 0042][isolation] removes cross-office copies; [0043][git] installs public trust in place. Extract [framing and flow control][relay] ([tests][frames]): immutable instance, engine `exec -i`, guest Node, private host socket, abort cleanup. Preserve Git. Its [guest settings][guest], leaf, CONNECT authorities and Git routes do not cover registries. Authority belongs to the computer, not a process: old scripts can use it while linked. Neither DM isolation nor a proxy provides general network containment.
- **Recovery.** Keep [OC mint intent → ID → targeted reconciliation][journal] separate from consent and turn receipts. Forget is local, not issuer deletion; ambiguous creates may need operator resolution. [Git forwarding][forward] revokes on completion/cancel and checks liveness during streaming, but requires GitHub service and Smart HTTP. Reuse lifetime semantics, not that route. No exactly-once install, package cache purge or remote revocation guarantee follows from a journal.

## Smallest useful delta (proposal)

Host maps an admitted computer to one connection and exact allowed registry origins and canonical repository paths. Only package GET/HEAD; reject ambiguous paths, foreign authority, writes and unapproved redirects before credential use. Strip guest auth; never expose bearer-bearing redirects. Public dependencies use normal unauthenticated routes. Prove client routing and trust in place without project edits. OC still needs a GAR provider and, for large bodies, a bounded streaming path **through OC**, not just from host to guest. A host OAuth bypass would change the gate and duplicate lifecycle ownership.

**Counterexample.** [Release evidence][labs] reports synthetic OC overlay 413 above 20 MiB by default, full buffering; increasing the cap is not streaming. Separately, uv `authenticate = "always"` failed before any proxy request. No better provider fixes that. CONNECT 39/40 versus fixed-host TLS 40/40 is a lead, not proof of transparent routing on old guests. Real GAR host-only reads, mock OAuth and Git results do not compose into a pass.

## Falsification, not a rollout

1. Freeze an existing DM pair, unchanged projects/locks, synthetic disjoint grants plus a common read, public transitive dependency and cold caches. First vary only client ingress: repeat pnpm 10.34.10 on Node 24.24.0 40 times per route, same small fixture, CONNECT vs fixed-host TLS. Count requests at relay **and** origin, failures and unchanged container IDs. Reject any route requiring replacement or lock/config edits. Include uv always-auth as a negative control; if required and unreachable, reopen client integration.
2. Hold working ingress fixed. Compare OC overlay vs candidate on two concurrent cold 21 MiB artifacts with a throttled reader; record first downstream byte before upstream EOF, peak RSS, hashes and cancel cleanup. Double size to detect body-proportional buffering. Exercise npm, pnpm, uv and pip including public dependencies. Check origin identity, denied sibling repo/redirect/write, guest files/env/argv/logs for canaries. Pause after mint, forget A, resume and retry a new version over an existing connection; no stale dispatch, B still succeeds. Separately expire A with refresh refused and test issuer-side denial; distinguish local refusal from upstream 403. Kill after mint, reopen twice, reconcile only matching intents. No silent reinstall.
3. Only with approval repeat with two live Slack/Google principals and real GAR; verify continuity on Docker, Podman and nerdctl. Remote revocation latency and engine/client coverage remain unknown. Cached bytes are not evidence of new access.

**Switch only if** an alternative demonstrably removes either maintained client-specific routing/trust work or the custom OC binary streaming/provider lifecycle while retaining those checks and surviving removal without moving computers or re-enrolling owners. Generic tunnelling alone is reference-only. If replacing OC is necessary, reopen the product decision first.

[manifest]: https://github.com/geminixiang/mikan/blob/8b401630a62a02b13148212ef4607ec446edcc4a/package.json
[receipt]: https://github.com/geminixiang/mikan/blob/8b401630a62a02b13148212ef4607ec446edcc4a/src/runtime/live-receipts.ts#L43-L50
[admit]: https://github.com/geminixiang/mikan/blob/8b401630a62a02b13148212ef4607ec446edcc4a/src/test/github-computer-admission.test.ts
[consent]: https://github.com/geminixiang/mikan/blob/8b401630a62a02b13148212ef4607ec446edcc4a/src/vault/consent-journal.ts
[personal]: https://github.com/geminixiang/mikan/blob/8b401630a62a02b13148212ef4607ec446edcc4a/docs/adr/0047-personal-workspace-and-sentry.md
[binding]: https://github.com/geminixiang/mikan/blob/8b401630a62a02b13148212ef4607ec446edcc4a/src/vault/github-computer-bindings.ts#L66-L112
[computer]: https://github.com/geminixiang/mikan/blob/8b401630a62a02b13148212ef4607ec446edcc4a/src/sandbox/github-computer.ts#L183-L245
[isolation]: https://github.com/geminixiang/mikan/blob/8b401630a62a02b13148212ef4607ec446edcc4a/docs/adr/0042-no-cross-office-files.md
[git]: https://github.com/geminixiang/mikan/blob/8b401630a62a02b13148212ef4607ec446edcc4a/docs/adr/0043-login-gives-git-in-dm.md
[relay]: https://github.com/geminixiang/mikan/blob/8b401630a62a02b13148212ef4607ec446edcc4a/src/sandbox/github-attachment.ts#L17-L204
[frames]: https://github.com/geminixiang/mikan/blob/8b401630a62a02b13148212ef4607ec446edcc4a/src/test/github-relay.test.ts
[guest]: https://github.com/geminixiang/mikan/blob/8b401630a62a02b13148212ef4607ec446edcc4a/src/sandbox/github-guest.ts
[journal]: https://github.com/geminixiang/mikan/blob/8b401630a62a02b13148212ef4607ec446edcc4a/src/vault/connector-binding/INTEGRATION.md
[forward]: https://github.com/geminixiang/mikan/blob/8b401630a62a02b13148212ef4607ec446edcc4a/src/vault/connector-binding/transport.ts#L891-L940
[labs]: https://github.com/geminixiang/mikan/blob/8b401630a62a02b13148212ef4607ec446edcc4a/docs/2.0.md#evidence-log--not-a-release-sign-off
