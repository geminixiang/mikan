---
status: accepted
---

# Remove executable extensions and keep skills as instructions

mikan no longer loads third-party executable modules into its host process.
The extension loader, registry, hooks, extension commands, schedules, secrets
UI, CLI management, package executable discovery, and extension public API are
removed as one breaking change.

The extension host exposed broad process authority across the harness,
Conversation runtime, platform adapters, Admin, CLI, schedules, vaults, and
package loading. Repository implementations were experiments, while the real
integration need was narrower: deliver reusable agent instructions and support
future host-mediated Sandbox capabilities. Preserving a hooks-only or
tools-only compatibility layer would retain most of the trusted-host seam
without a demonstrated implementation that justified it.

mikan discovers `SKILL.md` instructions in the conversation's skills and the read-only shared skills ([ADR 0039](0039-stable-2x-contract.md)). It does not import skill modules into the host.

Existing extension directories, data, schedules, and secrets are not deleted or migrated automatically. They simply stop being loaded.

Future Sandbox-to-host behavior must use a narrow, explicit capability owned by
the relevant runtime or platform module. It must not recreate a general
host-process plugin API.
