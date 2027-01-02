---
title: 升级到 2.0 前的检查
slug: zh-cn/upgrade-2.0.0
description: 选择旧版迁移、主机历史切换与回滚流程。
---

先用配套的状态和工作区副本演练测试版。本文不授权生产切换或稳定版发布。 [2.0 release gates](https://github.com/geminixiang/mikan/blob/main/docs/2.0.md)

使用 Workspace 或 Sentry 时，请[先升级所有 OpenConnector 工作进程](/zh-cn/sandbox/vault/)，验证账号限制生效后再启用个人访问。

请按[完整升级手册（英文）](/upgrade-2.0.0/)操作。先确认原版本：

- **1.8.x**：使用原来的 1.8.x 程序完成[状态迁移](/upgrade-2.0.0/#0-finish-state-migrations-on-18x)。2.0 没有 `mikan migrate`。
- **2.0 beta.5**：不要执行 1.8.x 迁移。先对配套副本执行 [Office 预检](/upgrade-2.0.0/#read-only-path-preflight)。预检不移动文件。

启动还原副本前，在已停止的原环境及副本上分别运行 `mikan office preflight`。`personal-schedule-unmatched` 表示复制后文件与登记不符，个人任务不会按原登记触发；`schedule-replay-risk` 表示待处理通知和复制的文件可能导致重复执行。请与原用户核对目标、投递及外部操作结果，切换时只由本人在私信重新建立缺失的未来任务。不要重试结果未知的操作。已删除的文件和已接受的通知需另行核对。

如果 1.8.x 迁移中断，请单独保留迁移失败的副本，恢复迁移前的配套备份，并在重试前核对和处理已发生的外部影响。已发布的 `0015-host-owned-office-state` 步骤中，如果 `auto-reply.jev` 和 `auto-reply` 同时存在，删除 `auto-reply.jev` 后中断，重试可能在没有提示的情况下将 Slack 自动回复模式从 `jev` 改为 `on`。

如果主工作树和链接工作树都已移动，请只在采用新布局的隔离容器内用副本测试，并显式传入两个已核实的路径：`git -C /workspace/scratch/main worktree repair /workspace/scratch/task`。如果链接工作树缺少 `.git` 指针，先与配套备份核对，不要凭预检结果猜测并重建指针。

[Office 事件](/zh-cn/events/)现在会读取创建时所在会话的历史。Slack 的 Metabase 报告如果沿用旧哈希，仍会运行，但无法访问 Metabase，顶层报告也不例外。请使用新版程序运行 `mikan office schedules`，逐条核对目标和内容后再批准 v2 哈希。旧版会忽略 `thread`，可能把回复发到顶层。降级前请停用讨论串和话题中的定时任务，等待已排队的工作完成。

停止所有写入进程，验证工作区、状态与配置能一起恢复。处理旧容器和共享账号后，再按手册[切换主机聊天记录](/upgrade-2.0.0/#host-history-cutover)。回滚时使用配套的旧数据和原程序，不要让旧版打开已升级的数据。

## 从较早的 2.0 测试版升级

停止写入，将状态、工作区、配置与 OpenConnector 一起备份。首次启动时，旧版留下、无法确认是否已送达的启动失败通知不会重发。看到 `Setup notice unconfirmed` 时，请查看原对话和实际执行结果。没看到通知不代表任务没有开始，请勿为验证而重发请求。

如果 Slack 办公室因无法恢复中断的任务而暂停，请先解决绑定问题，再在 24 小时的恢复期限内重启 mikan。旧版程序打开升级后的日志可能重发通知。回滚前请核对已执行的外部操作，再一并恢复升级前的备份和程序版本。
