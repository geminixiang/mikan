---
status: accepted
---

# ADR 0064: A Slack DM can work in an existing SSH project

## Decision

Keep the Office as the owner of the conversation, not necessarily the project filesystem. An operator can bind one Slack DM and its threads to a project on a POSIX machine. The host retains the Pi transcript, settings, original receipts, journal and delivery routes. The selected machine owns the working tree, tools and native accounts. The project directory is a starting location, not a sandbox. Anything the OS account can do is in scope for code executing there. Use a separate least-privileged account; do not point a personal binding at a team machine.

[ADR 0004](0004-persistent-offices-and-ephemeral-factory-floors.md) and [ADR 0022](0022-sandbox-contract-not-a-container-engine.md) required shared files because the host prepared inputs and advertised mounted skills, memory and scratch paths. That remains the managed OCI contract. A separate project does not require office migration, remote mounts or two writable copies. It needs explicit input and output: stage only the admitted receipt bytes, never an old workspace copy. The runner advertises the real directory, includes conversation memory as context and reads requested outputs using the same Pi execution environment as the edits. The old local workspace is not synced or deleted.

Use Pi Env's public `sshConnection`, packaged helper and `RemoteExecutionEnv`. System OpenSSH checks a pre-approved host key and uses an operator-selected identity. No new agent, account service, Radius dependency or connection initiated by a model-supplied address. Mikan owns admission, not SSH negotiation. The verified project revision includes the remote account, destination, folder and public host pin. A run admits one daemon start. A lost connection cannot silently redeploy under an existing turn. A later turn can reconnect after fresh authorization. The normal end of a run awaits cleanup and disconnect; network loss or process death can strand temporary inputs. Do not retry an uncertain operation.

A DM ID selects the policy even if authentication fails. Access then requires the original registered work, matching installation, DM, owner and revision, and a current peer check. A different user, shared chat, scheduled tick, web link, attachment-only receipt or unverified action is not a way to use that computer. A channel handoff needs the requester's verified **Start** and leaves the PR link in the DM for manual sharing. No managed credentials, OCI desktop, managed jobs, scheduled execution or configured MCP are silently substituted. A child may use only the four coding tools under the same live parent request and its own Pi-owned submission. No extra personal tools pass to the child.

## Alternatives

- A Radius-compatible enrollment and relay service adds machine grants, refresh, revocation, discovery and channel routing just to connect reachable machines. Use an existing network route. This does not solve NAT traversal.
- A second checkout synchronized back to the host needs conflict handling and makes it unclear which edits landed. Use one authoritative working tree.
- A permanent SSH session or a kept terminal cannot by itself establish current authorization or a job outcome. This change does not expose terminal or preview controls.

## Compatibility

Off unless configured. Channels, unbound DMs and other platforms keep the managed computer. The daemon still needs its OCI engine. Old journal anchors without a revision mean managed work. The new optional revision is not an instruction from chat. Desktop and Session View grants remain process-local. See [operator instructions](../../src/content/docs/sandbox/ssh-projects.md) for the smaller project tool set and file delivery rules.

## Migration

Stop intake, drain jobs, remove active schedules and settle work before changing the binding. Back up state, workspace and connector together; preserve the remote tree separately. Load the operator file at restart. No installer changes, account provisioning, key generation or automatic copying. Reconcile any previous managed computer, including its independent sign-ins. An unresolved change of computer refuses startup; restore the matching configuration rather than editing the journal. Interrupted attachment work cannot recover a temporary pathname and is not resubmitted. It must not prevent other eligible work in the office from binding.

## Rollback

Stop writers, inspect the original computer and reconcile outstanding effects and delivery. Remove a binding only after draining work under that binding. To downgrade, restore the matched backup and older binaries together, never start an older sender on the new journal. Restoring Mikan cannot reverse remote writes. Revoke the remote account's SSH access separately when no longer needed.

## Evidence

- [Binding and host pin tests](../../src/test/ssh-projects.test.ts), [transport and cancellation](../../src/test/ssh-project.test.ts), [private inputs](../../src/test/ssh-project-receipts.test.ts) and [journal recovery](../../src/test/ssh-project-recovery.test.ts).
- [DM journey](../../src/test/ssh-project-journey.test.ts) uses simulated Slack and model calls with an actual Pi daemon in place of the SSH connection. [Recovery](../../src/test/run-continuation.test.ts) and [child ownership](../../src/test/private-subagent.test.ts) exercise Pi Durable.
- Separate local experiment: OpenSSH connected to a loopback SSH fixture bridging exec to a network-disabled Linux container without mounts. Pi deployed its packaged helper and the runner read the staged upload, edited and tested code, reconnected on another turn, and refused offline work. This is not an external OpenSSH server or live Slack acceptance.

## Removal condition

None: keeping a real project on its owner's computer is an execution choice, not a transition to synchronized office storage.
