---
title: 配置
description: 配置启动、全局和对话设置、平台凭证、沙箱限制及环境变量。
---

## 首次设置

mikan 正常启动前需要一个全局设置文件。创建并检查一次，然后使用工作区启动 mikan：

```bash
mikan onboard
mikan --env-file ~/.mikan/mikan.env --sandbox=oci
```

状态目录和工作区根目录必须归 daemon 用户所有，且不允许组用户或其他用户写入。

## 设置位置

| 范围 | 路径                                               | 用途                   |
| ---- | -------------------------------------------------- | ---------------------- |
| 全局 | `~/.mikan/settings.json`                           | 所有对话必需的默认设置 |
| 对话 | `~/.mikan/conversations/<officeKey>/settings.json` | 一个对话的部分覆盖     |

在主机编辑全局设置、技能、模型和安装级 MCP。私信内的 `/admin` 只能管理该私信。

如需将某个 Slack 私信绑定到 [SSH 项目](/zh-cn/sandbox/ssh-projects/)，请使用主机上的可选文件 `~/.mikan/ssh-projects.json`（权限 `0600`），而非 `settings.json` 或 `--sandbox`。更改后需重启。

### Office key

每个对话都是一间**办公室**，由其平台加上该平台的原始对话 id 标识。存储路径使用由两者派生的 office key——`v1-<platform>-<readable-id>-<hash>`，例如 `v1-slack-c0aaaaaa1-1f4b9c0d2e3a5b7c`——因此两个恰好共用同一原始对话 id 的平台，永远无法访问彼此的文件、设置或凭证。同一个 key 同时命名工作区中的办公室目录及其 state directory。

office key 无法反推回原始平台 id，因此主机会在 `~/.mikan/office-registry.json` 维护一个注册表，记录每间办公室的平台和对话 id。用 `mikan office list` 可以读取它。

## 生成的设置

`mikan onboard` 创建：

```json
{
  "llm": {
    "provider": "anthropic",
    "model": "claude-sonnet-4-6",
    "thinkingLevel": "off"
  },
  "slack": {
    "replyMode": "top-level"
  },
  "sandbox": {
    "cpus": "0.5",
    "memory": "1g"
  }
}
```

## 设置字段

以下值由初始化生成。解析后的全局配置中必须包含 `llm.provider`、`llm.model` 和 `llm.thinkingLevel`；其他字段可以省略。

| 字段                | 初始化值                   | 说明                                                                                      |
| ------------------- | -------------------------- | ----------------------------------------------------------------------------------------- |
| `llm.provider`      | `anthropic`                | 主 AI 提供商                                                                              |
| `llm.model`         | `claude-sonnet-4-6`        | 主模型名称                                                                                |
| `llm.thinkingLevel` | `off`                      | `off`、`minimal`、`low`、`medium`、`high`、`xhigh` 或 `max`                               |
| `sandbox.cpus`      | `0.5`                      | mikan 管理的容器的 CPU 上限                                                               |
| `sandbox.memory`    | `1g`                       | mikan 管理的容器的内存上限                                                                |
| `github.*`          | 选择 GitHub 时写入 `repos` | GitHub adapter 要回应哪里、谁可以触发；见 [GitHub](/zh-cn/platform-adapters/github/#配置) |
| `slack.replyMode`   | `top-level`                | Slack 回复模式：`top-level` 或 `thread`                                                   |

`/pi-model` 写入部分对话覆盖。

Slack auto-reply 可通过 `/pi-auto-reply on|off|jev` 修改，并以 `slack.autoReply`（`on` 或 `jev`）保存在 `~/.mikan/conversations/<office-key>/` 下该 conversation 的 `settings.json`；`off` 会移除它。这个 key 只从 conversation 的设置读取，不会从全局设置文件读取，conversation office 中名为 `auto-reply` 的文件没有任何作用：`on` 会回应该 channel 中每条未明确 address mikan 的 human message，`jev` 则由 Jev 逐条判断消息是否在对 mikan 说话。已退役的 `autoReply` 与 `llm.autoReply` JSON 设置会被忽略，daemon 启动时会列出它们，方便删除。

任何对话都不能读取其他对话的工作文件。要共享文件，请发到另一个对话。

已退役的共享与门禁策略设置（`office.visibility`、`sandbox.workspace.doorPolicy`、`layout`、`visibility`，以及旧版 `sandbox.image.workspaceMount`）不再有作用。

## Jev

Jev 是 auto-reply 的 `jev` 模式以及 `jev` 工具使用的判断模型。mikan 会使用下列 pi-ai 内置 Jev model 中，第一个 provider 有 key 的：`openrouter/~typesafe/jev-latest`（`OPENROUTER_API_KEY`）、`typesafe/jev-latest`（`TYPESAFE_API_KEY`）、`vercel-ai-gateway/typesafe-ai/jev`、`cloudflare-workers-ai/typesafe/jev`、`opencode/jev-1.13`。都没有时，这些功能回到没有 Jev 时的行为。

要让 Jev 经由支持 System One 协议的 proxy，就像 Pi 设置 proxy 一样，在 `models.json` 只给内置 provider 设置 `baseUrl` 和 `apiKey`。内置 model 会保留，mikan 用该 key 发送到 proxy：

```json
{
  "providers": {
    "typesafe": { "baseUrl": "https://llm-gateway.example.com/v1", "apiKey": "<gateway key>" }
  }
}
```

## Skills

`skills` 规则使用相对于各自 `skills/` 的路径。`!pattern` 按 glob 排除，`+path` 精确恢复，`-path` 精确排除（包括已恢复的路径）。本地技能只用对话规则；共享技能使用最后一条匹配的对话规则，没有匹配时才用全局规则。

```json
{ "skills": ["!acme-skills/vendors/**", "+acme-skills/vendors/google-genai"] }
```

## MCP servers

在主机 `settings.json` 的 `mcpServers` 中配置不含凭证的服务器。含结构化凭证字段，或在环境变量值、命令参数、URL 路径等位置有明显 token 格式的条目不会连接。通过检查也不能存放凭证。旧的对话级条目会保留，但不会连接。个人访问通过 OpenConnector 和私信中的 `/login`。关联的 token 不通过环境变量或文件交给沙箱。

```json
{
  "mcpServers": {
    "acme-docs": { "url": "https://mcp.example.com/mcp" }
  }
}
```

## 平台凭证

正常 bot 模式至少需要一套完整的平台凭证：

| 平台     | 必需环境变量                                                                                         | 可选变量             |
| -------- | ---------------------------------------------------------------------------------------------------- | -------------------- |
| Slack    | `SLACK_APP_TOKEN`、`SLACK_BOT_TOKEN`                                                                 | —                    |
| Telegram | `TELEGRAM_BOT_TOKEN`                                                                                 | —                    |
| Discord  | `DISCORD_BOT_TOKEN`                                                                                  | —                    |
| GitHub   | `GITHUB_AGENT_TOKEN`、`GITHUB_WEBHOOK_SECRET`、`LINK_PORT`，以及 `settings.json` 中的 `github.repos` | 其他 `github.*` 设置 |

有关各平台的设置和权限，请参阅[平台适配器](/zh-cn/platform-adapters/)。

## CLI 参考

| 命令或选项                                     | 用途                                                      |
| ---------------------------------------------- | --------------------------------------------------------- |
| `mikan onboard`                                | 创建必需的全局设置文件                                    |
| `mikan [--sandbox=<spec>] [working-directory]` | 启动已配置的平台 bot；工作目录默认为 `~/.mikan/workspace` |
| `--env-file <path>`                            | 加载已保存的环境变量，不覆盖现有值                        |
| `--sandbox=oci \| oci:<image>`                 | 默认的 `oci` 使用与已安装的 mikan 版本匹配的发布镜像      |
| `mikan env`                                    | 显示完整的环境变量清单及当前的设置状态                    |
| `mikan --version`                              | 输出已安装版本                                            |
| `mikan --help`                                 | 显示 CLI 用法与平台令牌摘要                               |
| `mikan office list`                            | 列出每个 office key 及其平台和对话 id                     |
| `mikan office preflight <workspace>`           | 升级或恢复前离线检查旧路径和恢复排程的风险                |
| `mikan office storage`                         | 按历史文件大小列出已登记的对话，按字节降序排列            |
| `mikan office sessions [office-key]`           | 列出指定对话或全部已登记对话的会话与分支关系              |
| `mikan office schedules [office-key]`          | 列出周期排程及供运维人员核准的定义哈希                    |

**`mikan office storage`**

由本机安装的所有者执行。统计主机上的 `log.jsonl`、`sessions.db` 及 `-wal`、`-shm`、`-journal` 三种附属文件的合计，不打开 SQLite，也不读取聊天正文。`-` 表示缺少文件，`0` 表示零字节，`?` 表示无法检查。无法检查的对话不计入总量，命令返回 1。文件长度不代表磁盘实际占用、备份快照、会话数量或数据库健康状态。不含工作区、旧版聊天文件和未登记目录。

**`mikan office sessions`**

使用 `mikan office list` 的完整标识。本机所有者可查看创建时间（UTC）、ID、已记录的父会话与分支点，不显示正文或运行状态。逐一将完整数据库与 WAL 复制到主机私有临时目录，检查文件变动，只用 Pi 打开副本。请预留最大数据库、WAL 和 SQLite 工作空间。正常完成或出错会删除副本，强制终止后请检查残留的 `mikan-sessions-*` 目录。来源不稳定、不安全或不兼容时标记 `unavailable` 并返回 1。这不是原子备份。

升级前，请在 1.8.x 上运行 `mikan migrate`。详见 [2.0 升级指南](/upgrade-2.0.0/)。

## Observability：OTLP、Sentry 与 Phoenix

mikan 只维护一条 OpenTelemetry traces/metrics pipeline，并通过标准 OTLP HTTP/protobuf 导出。只有明确配置 OTLP endpoint 且 `OTEL_SDK_DISABLED` 不是 `true` 时才启用；零配置保持 no-op。Collector 可使用 `OTEL_EXPORTER_OTLP_ENDPOINT`，也可分别设置 `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` 和 `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`。base endpoint 会附加 `/v1/traces`、`/v1/metrics`，per-signal endpoint 必须包含完整路径。认证信息应放在对应的 `*_HEADERS`，不要写入 URL。

本地 [Arize Phoenix](https://github.com/Arize-ai/phoenix) 可设置 `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:6006/v1/traces`。Phoenix 接收 traces，不提供 OTLP metrics ingestion；metrics 请发送到 Collector 或其他 backend。mikan 在同一组 spans 上输出不含内容的标准 GenAI attributes 和最小 OpenInference projection，保留 provider、model、token counts、duration、status、session attribution和 tool name，不生成重复 spans。

`SENTRY_DSN` 启用 Sentry issue reporting，并把错误链接到当前 OpenTelemetry trace；Sentry 不会创建第二条 application trace/metric pipeline。如需把同一份 traces 同时发送到 Phoenix 和 Sentry，请使用 OpenTelemetry Collector fan-out。Sentry direct OTLP 当前支持 traces/logs，不支持 OTLP metrics。

仅支持 `http/protobuf`；`OTEL_TRACES_EXPORTER=none`、`OTEL_METRICS_EXPORTER=none` 可分别关闭 signal。mikan 不会输出 prompts、completions、消息文本、tool arguments/results、文件内容、credentials、tokens 或绝对路径；但会输出 model ID、token/cost 总量、耗时、payload 大小、tool 类别，以及 retry/compaction/budget 次数等无内容的操作 metadata。平台 conversation、session、message、thread 与 user identifiers 会以 raw operational ID 导出，让 trace 能直接对应来源；human-readable username、channel name 与 workspace name 仍不会输出。resource attributes 采用 allowlist，请勿在 `OTEL_RESOURCE_ATTRIBUTES` 中放入 secrets 或 paths。shutdown 会先 drain conversation work，再 flush/shutdown OTLP，最后 close Sentry。

## 环境变量别名

通过 mikan 配置辅助程序读取的环境变量也接受 `MIKAN_` 前缀。例如，`MIKAN_SLACK_APP_TOKEN` 和 `MIKAN_LINK_URL` 是 `SLACK_APP_TOKEN` 和 `LINK_URL` 的后备值；无前缀值优先。

daemon 的完整环境接口在源码树中以 manifest 声明；`mikan env` 会打印按平台和功能分组的带注释清单，并附上每个变量的当前状态，让你无需阅读代码即可审计一次部署。

mikan 将日志写入 stdout/stderr。请使用 PM2、systemd、Docker 或托管平台路由并保留日志。
