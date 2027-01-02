---
title: 設定
description: 起動、グローバルおよび会話設定、プラットフォーム認証情報、sandbox 制限、環境変数を設定します。
---

## 初回セットアップ

通常起動する前に、mikan にはグローバル設定ファイルが必要です。一度作成して内容を確認し、workspace を指定して mikan を起動します：

```bash
mikan onboard
mikan --env-file ~/.mikan/mikan.env --sandbox=oci
```

State と workspace のルートは daemon ユーザーが所有し、group や other に書き込みを許可しないでください。

## 設定の場所

| Scope        | Path                                               | 用途                                   |
| ------------ | -------------------------------------------------- | -------------------------------------- |
| Global       | `~/.mikan/settings.json`                           | すべての conversation に必須の既定値   |
| Conversation | `~/.mikan/conversations/<officeKey>/settings.json` | 1 つの conversation 用の部分的な上書き |

インストール全体の設定、スキル、モデル、MCP はホストで編集してください。DM の `/admin` が管理するのはその DM だけです。

Slack DM を [SSH プロジェクト](/ja/sandbox/ssh-projects/)に割り当てる場合は、`settings.json` や `--sandbox` ではなく、ホストの任意ファイル `~/.mikan/ssh-projects.json`（モード `0600`）を使います。変更後は再起動してください。

### Office key

すべての conversation は _office_ であり、その platform とプラットフォームの生の conversation id の組で識別されます。ストレージの path は両者から導出した office key — `v1-<platform>-<readable-id>-<hash>`、たとえば `v1-slack-c0aaaaaa1-1f4b9c0d2e3a5b7c` — を使うため、生の conversation id がたまたま一致する 2 つのプラットフォームが互いの files・settings・認証情報を指すことは決してありません。同じ key が workspace 内の office directory とその state directory を指します。

Office key は生のプラットフォーム id へ逆変換できないため、host は `~/.mikan/office-registry.json` に registry を保持し、各 office の platform と conversation id を記録します。読み出しには `mikan office list` を使ってください。

## 生成される設定

`mikan onboard` は次を作成します：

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

## 設定フィールド

以下の値は onboarding によって生成されます。解決後のグローバル設定では `llm.provider`、`llm.model`、`llm.thinkingLevel` が必須で、その他のフィールドは省略できます。

| フィールド          | Onboarding の値         | 説明                                                                                                 |
| ------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------- |
| `llm.provider`      | `anthropic`             | メイン AI provider                                                                                   |
| `llm.model`         | `claude-sonnet-4-6`     | メイン model 名                                                                                      |
| `llm.thinkingLevel` | `off`                   | `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max` のいずれか                                 |
| `sandbox.cpus`      | `0.5`                   | mikan が管理するコンテナの CPU 上限                                                                  |
| `sandbox.memory`    | `1g`                    | mikan が管理するコンテナのメモリ上限                                                                 |
| `github.*`          | GitHub を選ぶと `repos` | GitHub adapter が応答する場所とトリガーできる人。[GitHub](/ja/platform-adapters/github/#設定) を参照 |
| `slack.replyMode`   | `top-level`             | Slack 応答モード：`top-level` または `thread`                                                        |

`/pi-model` は conversation の部分的な上書きを書き込みます。

Slack auto-reply は `/pi-auto-reply on|off|jev` で変更し、`~/.mikan/conversations/<office-key>/` にあるその conversation の `settings.json` に `slack.autoReply`（`on` または `jev`）として保存します。`off` はそれを削除します。この key は conversation の設定からだけ読み取り、グローバル設定ファイルからは読み取りません。conversation office にある `auto-reply` という名前の file は何もしません。`on` は channel 内の mikan 宛てでない human message すべてに応答し、`jev` は message ごとに mikan 宛てかどうかを Jev が判断します。廃止済みの `autoReply` と `llm.autoReply` JSON 設定は無視され、daemon は起動時にそれらを表示するので削除できます。

他の conversation の workspace ファイルは読めません。共有するには、相手の conversation に投稿してください。

廃止された共有・door policy 設定（`office.visibility`、`sandbox.workspace.doorPolicy`、`layout`、`visibility`、および legacy の `sandbox.image.workspaceMount`）は効果を持ちません。

## Jev

Jev は auto-reply の `jev` モードと `jev` ツールが使う判断モデルです。mikan は pi-ai に組み込まれた次の Jev model のうち、provider に key がある最初のものを使います：`openrouter/~typesafe/jev-latest`（`OPENROUTER_API_KEY`）、`typesafe/jev-latest`（`TYPESAFE_API_KEY`）、`vercel-ai-gateway/typesafe-ai/jev`、`cloudflare-workers-ai/typesafe/jev`、`opencode/jev-1.13`。どれもなければ、これらの機能は Jev なしの動作に戻ります。

System One protocol を話す proxy 経由で Jev を使うには、Pi の proxy 設定と同じく `models.json` で組み込み provider に `baseUrl` と `apiKey` だけを指定します。組み込み model はそのまま残り、mikan はその key で proxy に送信します：

```json
{
  "providers": {
    "typesafe": { "baseUrl": "https://llm-gateway.example.com/v1", "apiKey": "<gateway key>" }
  }
}
```

## Skills

`skills` の対象は各 `skills/` からの相対パスです。`!pattern` は glob で除外し、`+path` は完全一致で復帰、`-path` は復帰したパスも完全一致で除外します。ローカルスキルには会話の設定だけが適用されます。共有スキルには会話で最後に一致したルールを使い、一致しなければ全体設定を使います。

```json
{ "skills": ["!acme-skills/vendors/**", "+acme-skills/vendors/google-genai"] }
```

## MCP servers

ホストの `settings.json` の `mcpServers` には認証情報のないサーバーだけを設定してください。構造化された認証フィールドや、環境変数、引数、URL パスなどの明らかな形式のトークンを検出すると接続しません。検査を通っても認証情報を置いてはいけません。古い会話別エントリは保存されたまま接続されません。個人アカウントには OpenConnector と DM の `/login` を使います。連携トークンは sandbox の環境変数やファイルには渡しません。

```json
{
  "mcpServers": {
    "acme-docs": { "url": "https://mcp.example.com/mcp" }
  }
}
```

## プラットフォーム認証情報

通常の bot mode には、少なくとも 1 組の完全な platform credentials が必要です：

| Platform | 必須の環境変数                                                                                       | 任意の変数               |
| -------- | ---------------------------------------------------------------------------------------------------- | ------------------------ |
| Slack    | `SLACK_APP_TOKEN`, `SLACK_BOT_TOKEN`                                                                 | —                        |
| Telegram | `TELEGRAM_BOT_TOKEN`                                                                                 | —                        |
| Discord  | `DISCORD_BOT_TOKEN`                                                                                  | —                        |
| GitHub   | `GITHUB_AGENT_TOKEN`、`GITHUB_WEBHOOK_SECRET`、`LINK_PORT`、および `settings.json` の `github.repos` | その他の `github.*` 設定 |

プラットフォーム固有のセットアップと権限については [プラットフォーム接続](/ja/platform-adapters/) を参照してください。

## CLI リファレンス

| コマンドまたはオプション                       | 用途                                                                               |
| ---------------------------------------------- | ---------------------------------------------------------------------------------- |
| `mikan onboard`                                | 必須のグローバル設定ファイルを作成                                                 |
| `mikan [--sandbox=<spec>] [working-directory]` | 設定済みの platform bots を起動。working directory の既定値は `~/.mikan/workspace` |
| `--env-file <path>`                            | 保存した環境変数を読み込みます。同名の既存の変数が優先されます                     |
| `--sandbox=oci \| oci:<image>`                 | 既定の `oci` はインストール済みの mikan に対応する公開イメージを使用               |
| `mikan env`                                    | 環境変数の完全なインベントリと、現在設定されている内容を表示                       |
| `mikan --version`                              | インストール済み version を表示                                                    |
| `mikan --help`                                 | CLI の使い方と platform-token のサマリーを表示                                     |
| `mikan office list`                            | 各 office key とそのプラットフォーム・conversation id を一覧表示                   |
| `mikan office preflight <workspace>`           | アップグレードや復元前にオフラインで旧パスとスケジュールの復元リスクを確認         |
| `mikan office storage`                         | 登録済みの会話を履歴ファイルのバイト数が多い順に表示                               |
| `mikan office sessions [office-key]`           | 指定した会話または全登録会話のセッションと分岐を表示                               |
| `mikan office schedules [office-key]`          | 定期スケジュールと、運用者が承認する定義ハッシュを表示                             |

**`mikan office storage`**

ローカルの所有者が実行します。ホスト上の `log.jsonl`、`sessions.db` と付随ファイル（`-wal`、`-shm`、`-journal`）の合計を表示します。SQLite やチャット本文は読みません。`-` はファイルなし、`0` はゼロバイト、`?` は確認不能です。確認不能な会話は合計から除外し、終了コードは 1 になります。ファイル長はディスク使用量、バックアップ時点の値、セッション数、データベースの健全性を示すものではありません。ワークスペース、旧ログ、未登録のディレクトリは対象外です。

**`mikan office sessions`**

`mikan office list` の完全なキーを指定します。ローカル所有者に作成日時（UTC）、ID、記録された親と分岐点を表示します。本文や稼働状況は表示しません。データベース全体と WAL を一つずつホストの非公開一時ディレクトリにコピーし、変更を確認して Pi でコピーだけを開きます。最大の DB と WAL、SQLite 作業領域の空き容量が必要です。通常終了時とエラー時はコピーを削除します。強制終了後は `mikan-sessions-*` の残存を確認してください。変更や安全性、互換性の問題があれば `unavailable` と表示し終了コード 1 を返します。原子的なバックアップではありません。

アップグレード前に 1.8.x で `mikan migrate` を実行してください。[2.0 アップグレードガイド](/upgrade-2.0.0/) を参照してください。

## Observability：OTLP、Sentry、Phoenix

mikan は単一の OpenTelemetry traces/metrics pipeline を所有し、標準 OTLP HTTP/protobuf で export します。明示的な OTLP endpoint があり、`OTEL_SDK_DISABLED` が `true` でない場合のみ有効です。ゼロ設定では no-op のままです。Collector には `OTEL_EXPORTER_OTLP_ENDPOINT`、signal ごとには `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` と `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` を使います。base endpoint には `/v1/traces` と `/v1/metrics` が追加され、per-signal endpoint には完全な path が必要です。認証は URL ではなく対応する `*_HEADERS` に置いてください。

ローカルの [Arize Phoenix](https://github.com/Arize-ai/phoenix) には `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:6006/v1/traces` を設定します。Phoenix は traces を受信しますが OTLP metrics ingestion は提供しません。metrics は Collector または別 backend に送ってください。mikan は同じ spans に content-free な標準 GenAI attributes と最小 OpenInference projection を付け、provider、model、token counts、duration、status、session attribution、tool name を duplicate spans なしで保持します。

`SENTRY_DSN` は Sentry issue reporting を有効にし、error を active OpenTelemetry trace に link します。Sentry が第2の application trace/metric pipeline を作ることはありません。同じ traces を Phoenix と Sentry の両方へ送る場合は OpenTelemetry Collector で fan-out してください。Sentry direct OTLP は現在 traces/logs をサポートしますが OTLP metrics はサポートしません。

サポート protocol は `http/protobuf` のみです。`OTEL_TRACES_EXPORTER=none` と `OTEL_METRICS_EXPORTER=none` で signal ごとに無効化できます。prompts、completions、message text、tool arguments/results、file contents、credentials、tokens、absolute paths は送信しません。一方で model ID、token/cost totals、timings、payload sizes、tool categories、retry/compaction/budget counts など、content-free な運用 metadata は送信します。platform conversation、session、message、thread、user identifiers は trace を送信元へ直接対応付けられるよう raw operational ID として export します。human-readable username、channel name、workspace name は引き続き送信しません。resource attributes は allowlist されるため、`OTEL_RESOURCE_ATTRIBUTES` に secrets や paths を入れないでください。shutdown は conversation work を drain した後に OTLP を flush/shutdown し、最後に Sentry を close します。

## 環境変数のエイリアス

mikan の設定 helper で読み込む環境変数は、`MIKAN_` prefix も受け付けます。たとえば `MIKAN_SLACK_APP_TOKEN` と `MIKAN_LINK_URL` は `SLACK_APP_TOKEN` と `LINK_URL` の fallback で、prefix なしの値が優先されます。

daemon の完全な環境インターフェースは、ソースツリー内の manifest として宣言されています。`mikan env` は、platform と feature ごとにグループ化された注釈付きインベントリを、各変数の現在の状態とともに表示するため、コードを読まずにデプロイを監査できます。

mikan はログを stdout/stderr に書き込みます。PM2、systemd、Docker、または hosting platform を使って転送、保持してください。
