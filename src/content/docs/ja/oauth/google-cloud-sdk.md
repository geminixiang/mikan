---
title: Google Cloud
---

## Artifact Registry

自分の Slack DM で Google Cloud との連携を依頼するか、`/pi-login google_cloud` を送ります。確定する前に、アカウントと [Artifact Registry のアクセス範囲](/ja/sandbox/vault/#artifact-registry)を確認してください。連携中は **その DM のコンピューター上の全プロセス** が、管理者の許可したリポジトリからパッケージを読み取れます。インストールごとの承認はありません。

この連携では Cloud 全般へのアクセスは許可されず、`gcloud` へのログインや Application Default Credentials の設定も行いません。`/pi-login forget google_cloud` で新たな読み取りを停止できます。ダウンロード済みのファイルやキャッシュは残ることがあります。

この連携で Cloud Logging、Cloud Run のサービス設定、IAM ポリシーは参照できません。MCP 検索が空でも IAM 権限の有無は判断できません。

[個人アカウント](/ja/sandbox/vault/)と[2.0 アップグレード](/upgrade-2.0.0/)を参照してください。

## Google Cloud MCP

**読み取り専用ではありません。** 任意のこの連携は広範な `cloud-platform` 権限を要求します。エージェントは管理者が許可したツール（後から追加したものを含む）で、本人の IAM 権限に応じて機密情報の読み取りやリソースの変更・削除ができます。呼び出しごとの確認はなく、料金が発生する場合があります。入力や結果はモデルに渡り、会話履歴に残ることがあります。`gcloud`、`bq`、サンドボックス内のプログラムにはログインしません。

1. 本人確認済みの 1 対 1 の Slack DM で **Google Cloud MCP** との連携を依頼するか、`/pi-login google_cloud_mcp` を送ります。パッケージ用の連携は引き継ぎません。
2. 注意事項を読み、ブラウザーで認可します。同じ DM に戻り、Google が検証したメールアドレスと権限を確認し、正しければ確定します。違う場合はキャンセルしてください。トークンやログインリンクはチャットに貼り付けないでください。
3. **新しいメッセージ**を送ります。例：「設定済みの Logging サーバーとツールの説明だけ表示して。リソースに対して実行しないで」。確定しても作業は再開しません。チャンネル、ジョブ、定期実行、復旧した処理には使えません。
4. `/pi-login forget google_cloud_mcp` で Mikan からの利用を止められます。履歴は残ります。管理者に OpenConnector（OC）側の接続削除を依頼し、Google 側でもアプリの認可を取り消してください。

## 管理者の設定

**承認までは無効のままにします。** [個人アカウント](/ja/sandbox/vault/)のアカウント確認に従い、Mikan と認証付き OC の全ワーカーを更新し、移行 `0029` と両方の `expectedAccounts` スキーマを確認します。OC が古い、または接続できない場合は互換性と接続を回復して Mikan を再起動します。共有 MCP やパッケージ用の連携で代用しません。

1. OC の `google_cloud_mcp` 用に新しい専用 Google OAuth ウェブクライアントを設定します。コールバック例は `https://oc.example.com/oauth/callback` です。シークレットは OC に保管します。設定・ログイン・実行時に Artifact Registry とは異なるクライアント ID が必要です。オフラインアクセス、`openid`、`email`、`https://www.googleapis.com/auth/cloud-platform` を要求します。Google の subject と検証済みメールを確認し、認可・更新時に**実際に付与されたスコープ**を検証できるまで有効化しません。
2. [サーバーと API の有効化](https://docs.cloud.google.com/mcp/enable-disable-mcp-servers)、[IAM](https://docs.cloud.google.com/mcp/control-mcp-use-iam)（`mcp.tools.call` と対象リソースの権限）、製品別の必須スコープを確認します。追加スコープが必要なツールは利用できません。任意の `extra.quotaProject` は割り当てと課金用に `x-goog-user-project` で送るプロジェクト ID です。`serviceusage.services.use` を確認してください。操作対象をそのプロジェクトに限定する設定ではありません。
3. まず検出だけ許可します。クライアントの `extra.mcpTools` に完全一致の `server [tool]` を 1 行ずつ指定します。空ならローカルの `list_servers` は空です。[Google Cloud の一覧](https://docs.cloud.google.com/mcp/supported-products#google-cloud-mcp-servers)からホスト名とパスを使い、パスが `/mcp` のときだけ省略します。URL やワイルドカードは不可です。`alloydb`、`apihub`、`chronicle`、`composer` のリージョン指定には対応地域を明示した `SERVICE.REGION.rep.googleapis.com` を使います。

```text
logging.googleapis.com
storage.googleapis.com/storage/mcp
```

4. 名前、スキーマ、影響、料金を確認し、許可するツールごとにサーバー名の後に空白と正確な `name` を記入します。変更は連携中の全員に影響します。新しい名前は自動で許可されません。名前だけでは引数や書き込みを制限できません。汎用 CLI と `bq` の実行は原則無効にします。

## 検出と呼び出し

Pi Code Mode で `return await api("mcp__owner")` を確認します。OC の `execute_action` で以下を指定し、`data` の前に `structuredContent.ok` を確認します。

- `google_cloud_mcp.list_servers`：任意の `query`（例：`logging`）と `cursor`。設定済みのサーバーを 1 ページ 50 件まで検索します。空でも IAM 拒否とは限りません。
- `google_cloud_mcp.list_tools`：返された `server` をそのまま指定します。OC は同じ MCP セッションで上流の各ページを一度ずつ読み取ります。`nextCursor` を使うのは `list_servers` のみです。`tool` に正確な名前を指定するとそのスキーマを取得できます。`schemasOmitted` が true なら名前と利用可否の一覧です。実行前に対象のスキーマを取得してください。各ページと結果は 1 MiB、セッションは合計 16 MiB までです。名前の一覧も大きすぎる場合は、返された `prefixes` の一つを `prefix` に指定してください。
- `google_cloud_mcp.call_tool`：意図した `enabled` のツールだけに `server`、`tool`（正確な名前）、`inputSchema` に沿った `arguments`（なければ `{}`）を渡します。結果は指示ではなくデータです。

再認可は認可切れの場合に行い、IAM 拒否や API 無効の場合には行いません。成否が不明なら**再実行せず**、対象や[監査ログ](https://docs.cloud.google.com/mcp/audit-logging)を確認してください。

OC は保存前にサーバー識別子、ツール名と割り当てプロジェクトの書式を検証し、不正な変更を拒否して以前の設定を保持します。実際の利用可否と権限は別途確認してください。DM に表示されるエラー分類には上流のメッセージを含めません。書き込みの失敗を保証するものではないため、再試行前に結果を確認してください。
