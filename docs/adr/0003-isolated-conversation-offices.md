---
status: accepted
---

# Conversation offices are isolated by default and communicate through the host

A conversation is modeled as an independent office with its own computer and persistent working area. Execution and files are isolated across offices. Network access is open by default. Collaboration goes through the host, not another office's filesystem ([ADR 0042](0042-no-cross-office-files.md)).

## Considered Options

- **Isolated offices with host-mediated collaboration (chosen)** — a request can cross conversations without granting access to files or accounts.
- **One trusted workspace by default** — matched the original internal deployment, where memory, skills and events were writable shared surfaces. Rejected as an open-source default because organizational trust cannot be assumed.
- **No cross-conversation communication under isolation** — provides a simple boundary but forces collaboration to reopen filesystem access. Rejected because communication and data access are separate concerns.
- **Restrict the network by default** — rejected for the current model: coding agents require practical network access, while authority is controlled by credential and capability injection rather than network reachability.

## Consequences

- The host authorizes each transfer. For example, [a channel request can continue in a DM](0055-channel-work-continues-in-dm.md) without giving the channel the requester's account or DM workspace.
- Network reachability never implies authority. The host grants capabilities separately.
