# Wiring the GitHub egress broker (for worker 8)

This module only adds new files. Everything below changes files that worker 8 owns. Seam names follow `.workspace/arch-spec/M1-SIGNATURES.md` C4 and the E1–E6 answers.

## Composition root (`src/main.ts`)

```ts
const egress = createEgressHost<BoundEffect>({
  engine: containerEngine(),
  image: sandboxImage,
  upstreamCa: undefined,
});
// shutdown: await egress.stop();
```

`image` must contain `node` because the sidecar runs on it; the published sandbox image does. `upstreamCa` stays `undefined` in production, so upstream TLS is verified against Node's root store. Only fixtures pass a CA here.

The host hands out four objects. Each goes only to its owner:

| Object                                       | Goes to                                                          | Used for                                                                                                                                                                                                             |
| -------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `egress.forwarder` (`GitHubForwarder`)       | Run, inside `AuthorizeGitHubMutation`                            | `OperationReceipt.dispatchOnce()` calls `forwarder.forward(request, effect)` once, after it persists the effect key.                                                                                                 |
| `egress.transport` (`PinnedGitHubTransport`) | Vault (168), when building the per-work `DispatchVerifiedGitHub` | After verifying the request, effect, work, resource and grant generation, Vault calls `transport(request, "Bearer …" or "Basic …")`. Git uses `Basic x-access-token:<token>`; REST and GraphQL use `Bearer <token>`. |
| `egress.describe`                            | Run and Vault, as a read-only verifier                           | Returns the frozen `{ kind, effectClass, origin, method, target, bodyDigest, bodySize }` for a handle this host issued. Any other handle throws.                                                                     |
| `egress.workEgress`, `egress.launchSpec`     | The trusted Sandbox launcher only                                | See below.                                                                                                                                                                                                           |

## Per accepted DM work (foreground turn, registered job, scheduled fire, owner button)

```ts
const work = egress.workEgress({
  container, // the DM's one container, from personalSpace()
  workStatus, // Run: () => "active" | "closed" for this work
  authorizeMutation, // Run: AuthorizeGitHubMutation bound to this work
  issueReadEffect, // Run: ephemeral BoundEffect for a matched read (see "Open")
  dispatch, // Vault: DispatchVerifiedGitHub bound to this work
});
const route = await work.attach(); // fails closed: ended work, unsafe engine, no live uid
const spec = egress.launchSpec(route); // { runAsUid, loopbackProxyPort, caCertificatePem, profile }
const profile = githubCliProfile(spec, "/usr/bin/gh");
// at work end (foreground return, job exit, cancel, container replacement):
await work.close();
```

The launcher must:

1. Start every process of this work with `<engine> exec --user <spec.runAsUid>[:<gid>]`. The engine sets the UID, so nothing in the guest can claim it. pi-env connections are cached per container today (`sandbox/container.ts#containerConnection`). They must be cached per (container, UID), and dropped on `close()`.
2. Write `profile.files` as root: the CA certificate with mode `0444` and the `gh` wrapper with mode `0555`, both under `/run/mikan-egress/<uid>/`. Then put `profile.env` into the work's shell env and prepend `profile.pathPrepend` to `PATH`. Do not set a global `HTTPS_PROXY`: only Git (per-URL proxy) and `gh` (wrapper) use the broker, and other traffic keeps its current path.
3. Give the work a `HOME` that its UID can write (for example `/tmp/home-<uid>` or a per-UID directory in the workspace).
4. Give a registered job its own `workEgress`. Never give it the foreground's route, because `close()` on the foreground disconnects that route's keep-alive connections and any surviving child.

## Removals this replaces

- `sandbox/container.ts:16-35` `withGitHubCredentialHelper` and its `GIT_CONFIG_*` helper injection. The placeholder `GH_TOKEN` would otherwise trigger it.
- The `github` family's `GH_TOKEN`, `GITHUB_TOKEN`, `GITHUB_OAUTH_*` env, and the `!gh auth git-credential` run env (`vault/credentials.ts`). Mikan never stages them now.

## Engine requirements

- The DM container must run with `--cap-drop ALL` and `--security-opt no-new-privileges` on a private network. `provisioner.ts` already does this. `attach()` checks the actual instance through `inspect` and refuses otherwise.
- `<engine> top <container> -eo uid,pid` must work. Before issuing a UID, the host checks that no live process holds it. If that check fails, `attach()` fails.
- The sidecar is `<container>-egress` with labels `mikan.managed=true` and `mikan.egress-for=<container>`. It is started with `--rm -i`, so it exits when its stdin closes. Reconcile and remove it together with its DM container.

## Shared workspace with distinct UIDs

Work processes no longer share one UID. Files that one work creates are owned by that work's UID. Pick a shared group for all work UIDs of a DM (for example `--user <uid>:<dmGid>`), make the workspace setgid and group-writable, run with `umask 002`, and set `core.sharedRepository=group` for Git. Files that 1.8 left owned by root need a one-time `chgrp -R`/`chmod -R g+w` in the manual upgrade. This is a consequential compatibility change for 164's UPGRADE notes.

## Open (QUESTIONS.md E7–E8)

- **E7.** The signatures say a read uses "an ephemeral effect", but no issuer is named. `issueReadEffect` is a placeholder name for Run's per-work closure.
- **E8.** The names `PinnedGitHubTransport` and `GitHubResponse` (`{ status, outcome }`, the private `Response` of C4) are mine. Rename them if the spec owner fixes other names.
