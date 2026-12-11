---
title: Vault
description: mikan 如何存储凭证，并让每次 run 获得共享 profile，再叠加发送者自己的凭证。
---

## State directory 和 vault 位置

state directory 为：

```text
~/.mikan/
```

重要内容包括：

```text
~/.mikan/
├── settings.json
├── conversations/
│   └── <office-key>/
│       └── settings.json
└── vaults/
    ├── <office-key>/          # 一个人的凭证，放在他的私信 office
    ├── shared/<name>/         # 共享 profiles，仅在主机上编辑
    └── extensions/            # 旧版保留 namespace；不会加载或挂载
```

全局设置文件位于 `~/.mikan/settings.json`。对话覆盖位于仅主机可见的 `~/.mikan/conversations/<office-key>/settings.json`。旧版 `<working-directory>/<conversationId>/settings.json` 会迁移一次，之后被忽略——对话目录会以可读写方式挂载进沙箱，因此设置有意存放在它们之外。

启动时，mikan 会拒绝全局可写或不归当前用户所有的 `~/.mikan`。新创建的 state/vault 目录和凭证文件使用私有模式，但现有的组/全局可读 state directory 不会自动收紧权限；请使用 `chmod 0700 ~/.mikan`。

## 所有凭证遵守同一条规则

凭证跟随发送者（[ADR 0037](https://github.com/geminixiang/mikan/blob/main/docs/adr/0037-credentials-follow-the-sender.md)）。mikan 用一张表按服务分组 key：GitHub、Google Workspace CLI、Google Cloud SDK、Sentry、OpenAI、Anthropic、Gemini、OpenRouter、Vercel、Cloudflare。其他任何 key 自成一个服务。对每个服务，一次 run 只有一个来源：

1. **你自己的凭证**：当这次 run 由你自己的消息启动，且你已在与 bot 的私信中用 `/login` 关联该服务。它存放在你私信的 vault 中，附带签名标记；只要 bot 已有与你的私信，在私信、频道和话题中都适用。
2. **共享 profile**：否则使用 `sandbox.defaultSharedVault` 指定、位于 `vaults/shared/` 的 profile。由运维人员在主机上编辑，并保持最小权限。开放触发界面永远得不到它。
3. **没有**：其他情况。

Session 链接、按钮、slash command、定时任务、后台任务通知、通过 app 发出的 Slack 消息，以及从历史补答的消息，只使用共享 profile。对话自己的 vault 不提供任何凭证。

Vault 包含一个 `env` 文件（`KEY=value`），文件型凭证另有文件（`gws.json`、`gcloud-adc.json`）。每次 run，mikan 传入选定的环境变量值，把选定的文件复制进沙箱，并让该服务的环境变量（例如 `GOOGLE_APPLICATION_CREDENTIALS`）指向它们：你自己的文件放在 `/run/mikan/credentials/<run>/`，run 结束时删除；共享文件放在 `/run/mikan/credentials/shared/`，与共享配置保持一致。Vault 目录永远不会被挂载。

使用你自己凭证的 run 会在专属于你和这个对话的沙箱容器中执行，其他人的进程（包括他们的后台任务）读不到这些凭证。但这个容器仍在对话共用的 workspace 中工作：这里其他人写的脚本、构建文件或 skill 可能会带着你的凭证在其中执行。只在你愿意把凭证托付给成员的对话中使用自己的凭证；在你与机器人的私信里，只有你会写入 workspace。后台任务始终在对话的容器中、使用任务启动时读取的共享凭证执行，因此必须以你身份进行的操作请在普通 run 中完成。要停止任务，请执行 `touch <job dir>/stop`。

平台 bot token 和其他 daemon 秘密永远不会进入沙箱。对话的沙箱由所有在其中发言的人共用，因此 run 环境中的凭证对该 run 的工具可见：共享凭证请保持最小权限；要移除自己的凭证，使用 `/login forget <service>`，并在来源端撤销 mikan 的访问权限。

Office key 由平台名称和平台原始 conversation id 一起哈希得出，因此两个平台即使原始 id 相同也无法读取彼此的凭证。

## `/pi-login`

在 DM / 私聊中运行：

```text
/pi-login
```

`/login` 会作为同一个命令被接受；Slack 注册的是 `/pi-` 拼写。

mikan 会创建一个有效期 15 分钟、指向你自己凭证的引导链接。你可以在网页中存储表中服务的 API key 或任何其他 key，也可以用 GitHub、Google Cloud SDK 或 Google Workspace CLI 登录。`/login forget <service 或 KEY>` 可再次移除。

该命令仅在 DM / 私聊中有效，因此共享频道中的其他人无法获取凭证引导链接。该链接是一个 bearer capability，凭证写入或 OAuth 回调完成后即被消耗——参阅 [Portal 身份验证和 capability 模型](/zh-cn/portal-auth-model/)。

## 启用链接服务器

对于生产部署，请设置公开 URL：

```bash
export LINK_URL="https://mikan.example.com"
```

如果未设置 `LINK_PORT`，当 `LINK_URL` 存在时，mikan 默认使用端口 `8181`。

也可以显式设置：

```bash
export LINK_PORT=8181
```

本地测试时，可以只设置：

```bash
export LINK_PORT=8181
```

此时 `/login` 链接会使用：

```text
http://localhost:8181
```

OAuth 回调 URL 为：

```text
<LINK_URL>/oauth/callback
```
