---
status: accepted
---

# Persistent offices and ephemeral factory floors are different execution products

[ADR 0064](0064-ssh-projects.md) narrows the shared-filesystem requirement to managed offices. A bound Slack DM can instead work in a separate SSH project without moving office state.

A conversation's default execution environment is a persistent, single-node office runtime: one durable workspace, strong environment isolation, and continuity across turns and runtime restarts. A sandbox runtime must preserve the authorized workspace projection across turns. Isolation alone is not enough. Managed OCI containers meet this contract ([ADR 0022](0022-sandbox-contract-not-a-container-engine.md)); temporary remote workers would receive explicit inputs and return results instead of serving as an office.

## Considered Options

- **Separate persistent offices from ephemeral factory floors (chosen)** — each interface uses the infrastructure's natural properties: local durable storage and bounded coworkers for continuous conversation work; disposable remote capacity for elastic fan-out.
- **Make every sandbox backend a selectable conversation runtime** — rejected because Kubernetes Agent Sandbox, Cloud Run sandbox, Cloudflare Sandbox, and E2B do not naturally provide the durable workspace contract a conversation office requires. Pretending they do pushes workspace synchronization, migration, and partial-failure complexity into every turn.
- **Make remote elastic sandboxes the default office** — rejected because a conversation's working state would need continual upload, download, conflict handling, and recovery. This weakens both reliability and the office abstraction.
- **Scale persistent offices across nodes immediately** — rejected for now. Moving live offices requires distributed communication routing, durable data transport, ownership transfer, and split-brain prevention. A single-node contract is honest and sufficient for current deployments.

## Consequences

- The office is single-node by contract until mikan explicitly designs office migration.
- [Subagents](0031-a-minimal-subagent.md) share the office computer. Their concurrency is deliberately limited by local capacity.
- A remote worker would not receive an implicit live workspace, personal connection, runtime handle, or durable local directory.
- Every factory job needs an explicit input package, capability/credential grant, deadline and budget, result contract, and teardown. Durable outputs must be returned to the office or a host control plane before teardown.
- Communication between the office and factory is message/result transport, not shared POSIX storage. This avoids turning WAN filesystem synchronization into a hidden requirement.
- The factory floor is a design alternative, not a shipped runtime.
