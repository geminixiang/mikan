# Wiring the GitHub egress broker (for worker 8)

This module only adds new files. Everything below changes files that worker 8 owns. Seam names follow `.workspace/arch-spec/M1-SIGNATURES.md` C4, E1–E8, and the round-1 review (`.workspace/review/m1-egress.md`).

## Composition root (`src/main.ts`)

```ts
const egress = createEgressHost<BoundEffect>({
  engine: containerEngine(),
  image: sandboxImage,
  upstreamCa: undefined,
});
await egress.recover(); // before admitting traffic: removes sidecars a crashed process left
// shutdown: await egress.stop();
```

`image` must contain `node`; the published sandbox image does. `upstreamCa` stays `undefined` in production, so upstream TLS is verified against Node's root store. Only fixtures pass a CA here.

## Per accepted DM work (foreground turn, registered job, scheduled fire, owner button)

Build everything for one work from **one channel**. A channel's `describe`, `forwarder` and `transport` refuse request handles matched for any other work.

```ts
const channel = egress.workChannel(container, workStatus); // workStatus: Run, () => "active" | "closed"
const authorizeMutation = run.authorizeGitHubMutation(work, channel.forwarder, channel.describe);
const issueReadEffect = run.issueReadEffect(work, channel.describe);
const dispatch = vault.dispatchVerifiedGitHub(work, channel.transport, channel.describe);
const workEgress = channel.open({ authorizeMutation, issueReadEffect, dispatch });
const route = await workEgress.attach(); // fails closed: ended work, unsafe engine, changed instance, no free uid
const spec = egress.launchSpec(route); // { runAsUid, loopbackProxyPort, caCertificatePem, profile }
const profile = githubCliProfile(spec, "/usr/bin/gh");
// at work end (foreground return, job exit, cancel, container replacement, daemon stop):
await workEgress.close();
```

- Run's `OperationReceipt.dispatchOnce()` calls `channel.forwarder.forward(request, effect)` once, after it persists the effect key. Run's read effect is single-use, issued for exactly that request.
- Vault verifies the request, effect, work, `facts.resource` against the enrolled resources, and the grant generation. It then calls `channel.transport(request, header)` once: `Basic x-access-token:<token>` for `kind: "git"`, `Bearer <token>` otherwise. Vault keeps the raw-header sink. It must never reach Run, Pi or another work.
- GraphQL is disabled: `gh` commands that use GraphQL fail with a 403 from the broker. Only REST (`gh api` on allowlisted routes) and Git work.

The launcher must:

1. Start every process of this work with `<engine> exec --user <spec.runAsUid>[:<dmGid>]`. The engine sets the UID; nothing in the guest can claim it.
2. Cache pi-env connections by engine, immutable container ID, work generation and UID; `sandbox/container.ts#containerConnection` caches by container name today. Close and evict the connection on `close()`, on container replacement and on daemon restart. A container name plus a UID can reconnect to the wrong process.
3. Write `profile.files` as root: the CA certificate with mode `0444` and the `gh` wrapper with mode `0555`, under `/run/mikan-egress/<uid>/`, owned by root and not group-writable. Then put `profile.env` into the work's shell env and prepend `profile.pathPrepend` to `PATH`. Do not set a global `HTTPS_PROXY`.
4. Give the work a `HOME` that only its UID can write.
5. Give a registered job its own channel. Each channel has its own sidecar, and `close()` resolves only after that sidecar has exited and been removed, so every live connection, including one held by a surviving child, is gone before anything is reused.

## Removals this replaces

- `sandbox/container.ts` `withGitHubCredentialHelper` and its `GIT_CONFIG_*` helper injection. The placeholder `GH_TOKEN` would otherwise trigger it.
- The `github` family's `GH_TOKEN`, `GITHUB_TOKEN`, `GITHUB_OAUTH_*` env, and the `!gh auth git-credential` run env (`vault/credentials.ts`).

## Engine requirements

- The DM container runs with `--cap-drop ALL`, `--security-opt no-new-privileges`, a private network and a private PID namespace. `provisioner.ts` already does this. `attach()` checks the actual instance on every call.
- `<engine> top <container> -eo uid,pid` must work. `attach()` fails if it can't read the live UIDs.
- Sidecars are unnamed, run as `65534` with no capabilities, join only the instance's network namespace, and carry the labels `mikan.managed=true`, `mikan.egress-instance=<container ID>` and `mikan.egress-generation=<generation>`. Reconcile must not adopt them; `recover()` removes them all.

## Shared workspace with distinct UIDs (offline, DM-only)

Work processes no longer share one UID. 164's upgrade doc owns this procedure:

- Use one group per DM, only for that DM's intended workspace. Never share helper binaries, profile or control paths, auth stores, another DM's paths or host state.
- Fix ownership offline, before admitting traffic. Verify the exact workspace roots, ownership, symlinks and hard links, and mount boundaries. Change only approved entries, preserve executable and sensitive modes, and refuse ambiguous state. Don't apply a blind recursive chmod, and never fall back to world-writable.
- Acceptance: two successive work UIDs of one DM can work together in the workspace. A sibling UID cannot alter the other's `/run/mikan-egress/<uid>/` helper or CA. A second DM can neither read nor write the workspace.

## Open

- Attribution redesign (E10: one container per work, or another engine-enforced scope) is pending the owner's decision. Until then, admission checks the UID that created the socket.
- GraphQL stays disabled until an authoritative parser is approved (E9).
