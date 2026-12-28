---
title: 升级到 2.0 前的检查
slug: zh-cn/upgrade-2.0.0
description: 选择旧版迁移、主机历史切换与回滚流程。
---

先用配套的状态和工作区副本演练测试版。本文不授权生产切换或稳定版发布。 [2.0 release gates](https://github.com/geminixiang/mikan/blob/main/docs/2.0.md)

请按[完整升级手册（英文）](/upgrade-2.0.0/)操作。先确认原版本：

- **1.8.x**：使用原来的 1.8.x 程序完成[状态迁移](/upgrade-2.0.0/#0-finish-state-migrations-on-18x)。2.0 没有 `mikan migrate`。
- **2.0 beta.5**：不要执行 1.8.x 迁移。先对配套副本执行 [Office 预检](/upgrade-2.0.0/#read-only-path-preflight)。预检不移动文件。

停止所有写入进程，验证工作区、状态与配置能一起恢复。处理旧容器和共享账号后，再按手册[切换主机聊天记录](/upgrade-2.0.0/#host-history-cutover)。回滚时使用配套的旧数据和原程序，不要让旧版打开已升级的数据。
