---
title: 技能
description: 工作区级和对话级技能的加载位置、沙箱路径与工具结构。
---

| 级别                 | 用途                             | 主机路径                                        | 沙箱内的运行时路径                |
| -------------------- | -------------------------------- | ----------------------------------------------- | --------------------------------- |
| 工作区级（全局技能） | 工作区内所有对话共享的工具       | `<workspace>/skills/<skill-name>/`              | `/shared/skills/<skill-name>/`    |
| 对话级（本地技能）   | 仅供一个对话/频道/私聊使用的工具 | `<workspace>/<office-key>/skills/<skill-name>/` | `/workspace/skills/<skill-name>/` |

用 `mikan office list` 查询 office key。Admin 只列出发起请求的私信中的本地技能（含嵌套技能），可创建和开关本地技能。共享技能在主机上编辑。

:::note
mikan 先加载工作区级技能，再加载对话级技能。如果两者定义了相同的 `name`，对话级技能会覆盖工作区级技能。
:::

:::note
所有对话都以只读方式挂载 `/shared/skills/`。要创建本对话自己的技能，请写入 `/workspace/skills/`。参阅 [Sandbox](/zh-cn/sandbox/)。
:::

## 目录结构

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

包含 `SKILL.md` 的目录会被视为一个技能根目录，不会递归搜索。mikan 也会发现配置的技能目录直属的独立 `.md` 文件。

基于目录的技能使用 `SKILL.md`：

```yaml
---
name: my-tool
description: Does something useful
---
Usage: run ./run.sh <args> from this skill directory.
```

`description` 必填。`name` 默认使用父目录名。请使用相对路径，`{baseDir}` 不会自动展开。

## 如何选择级别

工作区级技能适用于共享工具：公司 API、常用脚本、发布辅助工具、报告工具，或多个对话都会使用的任何能力。所有对话都只能读取，由管理员在主机上编辑。

对话级技能适用于本地工具：特定频道工作流、临时辅助工具，或不应出现在其他对话中的工具。每间办公室都可以写入它们，而且它们是 private 办公室唯一可写的级别。

## 关闭技能

要在某个对话中隐藏共享技能，请在主机上将 `-weekly-report` 这样的规则加入该对话的 [`skills`](/zh-cn/configuration/#skills)。从提示词排除不影响文件访问。
