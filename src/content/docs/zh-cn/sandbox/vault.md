---
title: 个人账户
description: 在私信中管理个人 OpenConnector 账户。
---

个人账户是可选功能。聊天、工作区文件和提醒不需要 OpenConnector。 [OpenConnector: `OPENCONNECTOR_ENDPOINT`, `OPENCONNECTOR_ADMIN_TOKEN`, `LINK_URL`](/sandbox/vault/#enable-personal-accounts)

在私信中用 `/login` 查看服务，`/login <service>` 连接，`/login forget <service>` 断开连接。个人账户不可用时，`/login` 会明确说明。登录链接仅限本人、短期有效且只能使用一次。不要打开别人的链接。如果提供方返回账户身份，连接后可在私信确认。

个人账户仅用于该私信中支持的 OpenConnector 操作，不会用于频道。关联的 token 不通过环境变量或文件交给沙箱，也不会用于登录 CLI。旧 vault 和自定义环境变量不会迁移为个人连接。

个人 vault 首次启用时会生成签名密钥。请随 `~/.mikan/personal-vault/` 一起安全备份。密钥丢失后，mikan 会隔离旧授权并生成新密钥；请在私信中重新运行 `/login`。

参阅[配置](/zh-cn/configuration/#mcp-servers)和 [2.0 升级指南](/upgrade-2.0.0/)。
