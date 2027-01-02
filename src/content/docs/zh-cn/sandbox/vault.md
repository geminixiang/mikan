---
title: 个人账户
description: 在私信中管理个人 OpenConnector 账户。
---

以下关联步骤不适用于绑定 [SSH 项目](/zh-cn/sandbox/ssh-projects/)的 Slack 私信。请使用远程计算机上的账号。`/pi-login forget <service>` 只解除托管账号的关联。

个人账户是可选功能。聊天、工作区文件和提醒不需要 OpenConnector。 [OpenConnector: `OPENCONNECTOR_ENDPOINT`, `OPENCONNECTOR_ADMIN_TOKEN`, `LINK_URL`](/sandbox/vault/#enable-personal-accounts)

在 Slack 私信里说「帮我登录 GitHub」，或说出其他已配置个人 OAuth 的服务名称，Mikan 就能发送私人登录按钮。在浏览器授权后回到原对话，核对账号，再确认或取消。如果无法确认按钮是否送达，请按私信指引操作。不要把凭据或登录链接粘贴到聊天中。

如果 Sentry 提供数字用户 ID，请核对后再确认。只有一个已确认的 Workspace 或 Sentry 账号时，可以省略连接名称；有多个候选项时请明确指定。登录期间个人工具可能暂停，登录过期后其他已确认的服务可以继续使用，过期账号不会被激活。管理员提供的连接如果没有已签名的别名，即使名称是 `default` 也要明确指定。

只有符合条件的 GitHub 请求可以自动继续。例如，请 Mikan 克隆私有仓库并准备环境。确认 GitHub 账号后，Mikan 可以克隆仓库，并提示你登录 Google Cloud 以获取[私有软件包](#artifact-registry)。请先了解私信计算机的读取权限，再确认 Cloud 账号，然后在同一消息串中回复「继续配置环境」。Mikan 不会再次克隆仓库。

不加服务名即可查看已在本机配置的 OAuth 服务，不会启动授权。[配置和连接 GitHub（英文）](/sandbox/vault/#configure-a-provider-oauth-app)

在私信中用 `/pi-login`（Slack）或 `/login`（Discord、Telegram）查看服务，加上服务名即可连接。Slack 用 `/pi-login forget <service>`，Discord 和 Telegram 用 `/login forget <service>`，即可停止 Mikan 使用该账户。团队的 OpenConnector 中仍保留账户连接，如需删除请联系管理员。个人账户不可用时，`/login` 会明确说明。登录链接仅限本人、短期有效且只能使用一次。不要打开别人的链接。如果提供方返回账户身份，连接后可在私信确认。

如果个人 MCP 操作结束时 Mikan 无法再次核实关联账号，就会丢弃结果。操作可能已经生效，请先到对应服务核实，再决定是否重试。

主机不会通过文件或环境变量将关联令牌交给沙箱。使用支持 Git 的 OpenConnector 时，连接 [GitHub](/zh-cn/oauth/github/) 后也可在私信中使用 `git` 和 `gh`。频道不继承此连接。旧 vault 和自定义环境变量不会迁移为个人连接。

个人 vault 首次启用时会生成签名密钥。请随 `~/.mikan/personal-vault/` 一起安全备份。密钥丢失后，mikan 会隔离旧授权并生成新密钥；请在私信中重新运行 `/login`。

## Google Cloud MCP

如需让智能体使用 Cloud 工具，请单独登录 [Google Cloud MCP](/zh-cn/oauth/google-cloud-sdk/#google-cloud-mcp)。仅限处理你在 Slack 私信中发来的实时消息，可能包含写入操作。此连接需要验证账号，与软件包权限无关。

## Artifact Registry

如果项目已配置 Google Artifact Registry，就可以在 Slack 个人私信中直接使用 `uv` 或 `npm`，无须关联 GitHub。

**确认前请注意**：关联 Google Cloud 期间，私信计算机上的所有进程都能从管理员明确允许且你的账号有权访问的仓库读取软件包，包括其他项目、构建钩子、安装脚本和后台进程。安装时不会逐次请求批准。频道不会获得此权限，Google OAuth 令牌也不会传给沙箱。

### 安装私有依赖

1. 在经过身份验证的 Slack 个人私信中说「帮我登录 Google Cloud」，或发送 `/pi-login google_cloud`。在浏览器中授权后，回到原私信核对并确认账号。如果你在安装还需逐次批准时就已关联，请发送 `/pi-login google_cloud` 并重新确认。
2. 在同一消息串中回复项目目录和要执行的操作。确认账号后即可读取软件包，但之前的请求不会自动恢复。
   - **Python：**「在 `scratch/demo` 中先运行 `uv lock`，再运行 `uv sync --locked --extra web --group dev`。」请换成项目实际使用的可选依赖和依赖组名称。可以在已有的 `.venv` 中反复同步。
   - **npm：**「在 `scratch/app` 中运行 `npm install`。」如果想按锁文件全新安装，改用 `npm ci`。它会先删除已有的 `node_modules`。

OpenConnector 支持读取 Python 的 simple 索引和 wheel，以及 npm 的软件包元数据和 tarball。不支持 Python 源码发行包，也不保证能读取单独的 `.whl.metadata` 文件。

仅凭 `401` 不能判断账号是否已关联。请检查 `/pi-login` 的结果、项目配置的仓库网址和你的仓库权限。

关联不会登录 `gcloud`，不会创建 Application Default Credentials，也不提供通用的 Cloud 访问权限。如果要用自己的凭据直接登录同一主机名下的仓库，**请先发送 `/pi-login forget google_cloud` 解除关联**。此后不能再通过 Mikan 读取新内容，但已下载的文件和缓存不会被清除。

### 查询仓库格式

可以问「`projects/acme-lab/locations/us-central1/repositories/tools` 是 npm 还是 Python 仓库？」请提供资源全名，使用标准项目 ID，不要使用项目编号或带域名的 ID。此查询只返回仓库名称和格式。

[管理员设置（英文）](/sandbox/vault/#operator-setup)：`google_cloud` 的 `extra.garRepositories`（读取软件包）和 `extra.garReadRepositories`（查询仓库名称和格式）相互独立。在各列表中每行填写一个准确的仓库 HTTPS 根网址，末尾不加 `/` 或 `/simple`。留空即禁用对应操作。用户还须具备相应的 Google IAM 权限。

## Workspace 和 Sentry 账号核验

切换账号后连接 ID 可能不变，因此 Mikan 还会将个人 MCP 授权绑定到已确认的服务商账号 ID。如果凭据缺少已验证的 ID，请在私信中重新登录并确认账号。如果提示需要升级 OpenConnector，请联系管理员。

**管理员应先升级 OpenConnector。** 等待任务结束，备份两个系统，应用 OC 迁移 `0029_expected_accounts.sql`。旧版工作进程可能忽略新版签发的令牌限制，因此须先升级所有 OC 工作进程，再启动新版 Mikan。账号 ID 可能是邮箱地址，请保护 OC 令牌数据库、管理清单及备份。

检查 `/openapi.json` 中的 `RuntimeTokenCreateRequest` 和 `RuntimeTokenSummary` 是否都有 `expectedAccounts`。演练时确认签发响应与请求完全一致，并验证在同一连接 ID 下换账号后操作会被拒绝。其他明确授权的凭据连接仍可用，但绑定账号的令牌不能使用虚拟 `no_auth` 连接。

启动时如果无法读取 OpenAPI 或确认两项结构，Mikan 不会申请个人执行令牌。恢复访问后请重启 Mikan。如果未通过签发前验证，或已确认被拒绝的令牌失效，本轮聊天可继续，但不使用个人 MCP。Mikan 会记录警告，不会去掉账号核验再试。若无法确认令牌已撤销，本轮会停止。回滚前等待任务结束，核对并撤销相关令牌，再恢复配套版本和备份。无法执行核验的版本应保持这些账号断开。

参阅[配置](/zh-cn/configuration/#mcp-servers)和 [2.0 升级指南](/upgrade-2.0.0/)。
