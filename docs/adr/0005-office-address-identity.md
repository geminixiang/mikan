---
status: accepted
---

# Office address identifies a conversation

A conversation office is identified internally by its platform and raw platform
conversation ID. `src/office/index.ts` derives a versioned, filesystem-safe
`OfficeKey` from both values; the readable part is diagnostic only and the
SHA-256 digest is the collision-resistant identity component.

Platform adapters continue to use raw IDs at their external I/O boundaries. Runtime session state (runner cache, queues, barriers, busy/stop checks) uses both the office address and the session key. Two platforms sharing a raw conversation ID must not select each other's state.

The same office key names the working directory under the workspace root and the host state directory under `<state-dir>/conversations/`. The registry preserves the mapping because the key is not reversible. The sandbox sees its own working directory as `/workspace`, not the host layout. See the [2.x compatibility examples](0039-stable-2x-contract.md).
