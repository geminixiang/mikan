---
title: 个人账户
description: 在私信中管理个人 OpenConnector 账户。
---

个人账户是可选功能。聊天、工作区文件和提醒不需要 OpenConnector。 [OpenConnector: `OPENCONNECTOR_ENDPOINT`, `OPENCONNECTOR_ADMIN_TOKEN`, `LINK_URL`](/sandbox/vault/#enable-personal-accounts)

在 Slack 私信里说「帮我登录 Google Cloud」，或说出其他已配置个人 OAuth 的服务名称，Mikan 就能发送私人登录按钮。在浏览器授权后回到原对话，核对账号，再确认或取消。如果无法确认按钮是否送达，请按私信指引操作。不要把凭据或登录链接粘贴到聊天中。

登录不等于批准操作。只有符合条件的 GitHub 请求可以自动继续。其他服务登录后，请告诉 Mikan 下一步做什么。安装私有依赖仍须另行批准。

例如，请 Mikan 克隆私有仓库并准备环境。确认 GitHub 账号后，如果项目需要 Artifact Registry 私有软件包，Mikan 可以在同一私信中提供 Google Cloud 登录按钮。确认 Cloud 账号后，请在原处回复“继续安装”。若 Cloud 已关联，Mikan 可以直接提出安装申请。批准前请核对目录和软件包来源。首次安装需要干净的目标目录，请先保留已有的 `.venv` 或 `node_modules`，再决定如何处理。

不加服务名即可查看已在本机配置的 OAuth 服务，不会启动授权。[配置和连接 GitHub（英文）](/sandbox/vault/#configure-a-provider-oauth-app)

在私信中用 `/pi-login`（Slack）或 `/login`（Discord、Telegram）查看服务，加上服务名即可连接。Slack 用 `/pi-login forget <service>`，Discord 和 Telegram 用 `/login forget <service>`，即可停止 Mikan 使用该账户。团队的 OpenConnector 中仍保留账户连接，如需删除请联系管理员。个人账户不可用时，`/login` 会明确说明。登录链接仅限本人、短期有效且只能使用一次。不要打开别人的链接。如果提供方返回账户身份，连接后可在私信确认。

如果个人 MCP 操作结束时 Mikan 无法再次核实关联账号，就会丢弃结果。操作可能已经生效，请先到对应服务核实，再决定是否重试。

主机不会通过文件或环境变量将关联令牌交给沙箱。使用支持 Git 的 OpenConnector 时，连接 [GitHub](/zh-cn/oauth/github/) 后也可在私信中使用 `git` 和 `gh`。频道不继承此连接。旧 vault 和自定义环境变量不会迁移为个人连接。

个人 vault 首次启用时会生成签名密钥。请随 `~/.mikan/personal-vault/` 一起安全备份。密钥丢失后，mikan 会隔离旧授权并生成新密钥；请在私信中重新运行 `/login`。

在 Slack 私信中使用 `/pi-login google_cloud` 关联并确认帐号后，可以问「`projects/acme-lab/locations/us-central1/repositories/tools` 是 npm 还是 Python 仓库？」请换成实际资源全名。只查询名称和格式，不会让沙箱中的 gcloud 登录或授权安装。需要 Google IAM 权限，且管理员须[单独启用查询](/sandbox/vault/#artifact-registry-in-slack-dms)。

## 安装私有依赖

沙箱返回 `401` 并不表示私信中的账号未关联。在自己的电脑登录不会授权远程环境。请在 Slack 私信中指定项目目录，让 Mikan 安装锁定的依赖。管理员须在 `extra.garRepositories` 中允许该仓库的完整根网址，仅有元数据查询权限并不足够。

核对项目、账号、来源和锁文件后再批准。安装器仅支持首次安装：`uv sync --locked` 只用 wheel，`npm ci` 不执行安装脚本。不会覆盖已有的 `.venv` 或 `node_modules`。请使用新的工作副本，不要为通过检查而删除环境。确认卡片不代表安装完成，请等待主机报告结果。

点击 **Confirm installation** 后，请在同一私信或消息串中查看受理通知和后续结果。Slack 的加载动画不代表安装已开始。确认卡五分钟后失效。若未收到结果，再次申请前请先检查项目和原对话。

直接说「帮我把 scratch/demo 的环境装好」。Mikan 可以从锁文件识别单个私有仓库，供你核对后批准，不必手动提供网址。主机管理的 Cloud 账号不会出现在 `gcloud auth list` 或通用 MCP 连接列表。若之前安装失败留下了不完整的 `.venv`，请先检查；你可以明确要求把它移到未使用的路径再安装。移动后的脚本可能仍指向原路径。

## Workspace 和 Sentry 账号核验

切换账号后连接 ID 可能不变，因此 Mikan 还会将个人 MCP 授权绑定到已确认的服务商账号 ID。如果凭据缺少已验证的 ID，请在私信中重新登录并确认账号。如果提示需要升级 OpenConnector，请联系管理员。

**管理员应先升级 OpenConnector。** 等待任务结束，备份两个系统，应用 OC 迁移 `0029_expected_accounts.sql`。旧版工作进程可能忽略新版签发的令牌限制，因此须先升级所有 OC 工作进程，再启动新版 Mikan。账号 ID 可能是邮箱地址，请保护 OC 令牌数据库、管理清单及备份。

检查 `/openapi.json` 中的 `RuntimeTokenCreateRequest` 和 `RuntimeTokenSummary` 是否都有 `expectedAccounts`。演练时确认签发响应与请求完全一致，并验证在同一连接 ID 下换账号后操作会被拒绝。其他明确授权的凭据连接仍可用，但绑定账号的令牌不能使用虚拟 `no_auth` 连接。

启动时如果无法读取 OpenAPI 或确认两项结构，Mikan 不会申请个人执行令牌。恢复访问后请重启 Mikan。如果未通过签发前验证，或已确认被拒绝的令牌失效，本轮聊天可继续，但不使用个人 MCP。Mikan 会记录警告，不会去掉账号核验再试。若无法确认令牌已撤销，本轮会停止。回滚前等待任务结束，核对并撤销相关令牌，再恢复配套版本和备份。无法执行核验的版本应保持这些账号断开。

参阅[配置](/zh-cn/configuration/#mcp-servers)和 [2.0 升级指南](/upgrade-2.0.0/)。
