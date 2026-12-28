---
title: GitHub
---

在私信中通过 OpenConnector 连接账户。运行 `/login` 查看可用服务。

在自己的私信中发送 `/login github`（Slack 用 `/pi-login github`）并确认账号。从下一条消息开始，该私信里的 `git` 和 `gh` 就会以你的身份通过 HTTPS 工作，新的 commit 也会使用你的 GitHub 名称和 noreply 邮箱。SSH 格式的 GitHub remote 会自动改走 HTTPS。沙箱内无需任何设置：token 留在主机，由主机添加到发往 GitHub 的请求。频道不继承私信中的登录。在共享电脑上自行登录后，其他人也能使用该账户。

管理员需要使用支持 [Git over HTTPS](https://github.com/geminixiang/mikan/blob/main/docs/testing/github-computer.md) 的 OpenConnector。否则已关联的账号仍可使用 GitHub 操作，但不能使用 `git` 或 `gh`。不支持 Git LFS、release 文件上传，以及超过 128 MiB 的上传或 1 GiB 的下载。GitHub adapter 的主机身份与此无关。

参阅[个人账户](/zh-cn/sandbox/vault/)和 [2.0 升级指南](/upgrade-2.0.0/)。
