---
title: Skills
description: Load locations, sandbox paths, and tool structure for workspace-level and conversation-level skills.
---

| Level                             | Purpose                                                    | Host path                                       | Runtime path inside sandbox       |
| --------------------------------- | ---------------------------------------------------------- | ----------------------------------------------- | --------------------------------- |
| Workspace-level (global skills)   | Shared tools available to all conversations in a workspace | `<workspace>/skills/<skill-name>/`              | `/shared/skills/<skill-name>/`    |
| Conversation-level (local skills) | Tools for one conversation / channel / DM only             | `<workspace>/<office-key>/skills/<skill-name>/` | `/workspace/skills/<skill-name>/` |

Use `mikan office list` to find the office key. Admin lists only skills in the issuing DM, including nested skills. Create and toggle local skills there; edit shared skills on the host.

:::note
mikan loads workspace-level skills first, then conversation-level skills. If both sides define the same `name`, the conversation-level skill overrides the workspace-level skill.
:::

:::note
All conversations mount `/shared/skills/` read-only. Create conversation skills in `/workspace/skills/`. See [Sandbox](/sandbox/).
:::

## Directory structure

```text
<workspace>/
├── skills/
│   └── my-global-tool/
│       ├── SKILL.md
│       └── run.sh
└── v1-slack-c0123456789-<digest>/
    └── skills/
        └── my-local-tool/
            ├── SKILL.md
            └── run.sh
```

A directory containing `SKILL.md` is treated as one skill root and is not searched recursively. mikan also discovers standalone `.md` files directly under a configured skills directory.

A directory-based skill uses `SKILL.md`:

```yaml
---
name: my-tool
description: Does something useful
---
Usage: run ./run.sh <args> from this skill directory.
```

`description` is required. `name` defaults to the parent directory name. Use relative paths; `{baseDir}` is not expanded.

## Which level to use

Workspace-level skills are good for shared tools: company APIs, common scripts, release helpers, reporting tools, or any capability used by multiple conversations. They are read-only in every conversation; the operator edits them on the host.

Conversation-level skills are good for local tools: a specific channel workflow, a temporary helper, or tools that should not appear in other conversations. Every office can write them, and they are the only writable level a private office has.

## Turning skills off

The admin portal can turn local skills on and off. To override an inherited skill, use the
conversation's [skill rules](/configuration/#skills) on the host. For example, adding
`-weekly-report` to one conversation's `skills` array hides that directory from its prompt
without changing other conversations. Remove just that entry to inherit the workspace setting again.
Excluding a skill does not revoke file access.
