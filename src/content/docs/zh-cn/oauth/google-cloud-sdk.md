---
title: Google Cloud
---

在自己的 Slack 私信中请 Mikan 关联 Google Cloud，或发送 `/pi-login google_cloud`。确认前，请核对账号并了解 [Artifact Registry 的访问范围](/zh-cn/sandbox/vault/#artifact-registry)。关联期间，**这台私信计算机上的所有进程**都能从管理员允许的仓库读取软件包，无须逐次批准安装。

此关联不提供通用的 Cloud 访问权限，不会登录 `gcloud` 或配置 Application Default Credentials。发送 `/pi-login forget google_cloud` 可停止新的读取。已下载的文件和缓存可能仍会保留。

这项关联不能查询 Cloud Logging、Cloud Run 服务配置或 IAM 政策。MCP 搜索结果为空是正常的，不能据此判断 IAM 权限。

参阅[个人账户](/zh-cn/sandbox/vault/)和 [2.0 升级指南](/upgrade-2.0.0/)。
