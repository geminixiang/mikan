---
title: 個人アカウント
description: DM で OpenConnector の個人アカウントを管理します。
---

個人アカウントは任意です。チャット、ワークスペースのファイル、リマインダーに OpenConnector は不要です。 [OpenConnector: `OPENCONNECTOR_ENDPOINT`, `OPENCONNECTOR_ADMIN_TOKEN`, `LINK_URL`](/sandbox/vault/#enable-personal-accounts)

サービス名を省くと、認可を開始せずにローカルで設定済みの OAuth サービスを確認できます。[GitHub の設定と接続手順（英語）](/sandbox/vault/#configure-a-provider-oauth-app)

DM で Slack は `/pi-login`、Discord と Telegram は `/login` を使い、サービス名を付けて接続します。Slack の `/pi-login forget <service>`、Discord と Telegram の `/login forget <service>` は Mikan のアクセスだけを解除します。チームの OpenConnector に残る接続を削除したい場合は管理者に依頼してください。個人アカウントを利用できない場合は `/login` に表示されます。リンクは本人専用で、有効期限が短く、1 回だけ使えます。他人のリンクは開かないでください。プロバイダーがアカウント情報を返した場合は DM で確認できます。

個人用 MCP の操作が終わった時点で連携アカウントを確認できない場合、Mikan は結果を破棄します。操作自体は完了している可能性があるので、再試行する前にサービス側で結果を確認してください。

DM の連携トークンはファイルや環境変数で sandbox に渡されません。対応する OpenConnector なら [GitHub](/ja/oauth/github/) 連携後に DM で `git` と `gh` も利用できます。チャンネルに連携は引き継がれません。従来の vault や任意の環境変数は個人アカウントには引き継がれません。

有効な personal vault の初回起動時に署名鍵が作られます。`~/.mikan/personal-vault/` と一緒に安全にバックアップしてください。鍵を失うと古い grant が隔離され、新しい鍵が作られます。DM の `/login` で再接続してください。

Slack の DM で `/pi-login google_cloud` を実行し、アカウントを確認後、「`projects/acme-lab/locations/us-central1/repositories/tools` は npm と Python のどちらですか？」と実際のリソース名で尋ねます。取得するのは名前と形式だけで、サンドボックスの gcloud へのログインやインストールの承認は行いません。Google IAM の権限と[管理者による個別の設定](/sandbox/vault/#artifact-registry-in-slack-dms)が必要です。

## 非公開パッケージのインストール

サンドボックスの `401` だけでは DM のアカウント連携状態は分かりません。手元の PC でログインしてもリモート環境には引き継がれません。Slack の DM でプロジェクトのディレクトリを指定し、ロックファイルに従ったインストールを依頼します。管理者は `extra.garRepositories` に対象リポジトリの正確なルート URL を登録する必要があります。メタデータの参照権限だけでは不十分です。

プロジェクト、アカウント、取得元とロックファイルを確認してから承認してください。初回の `uv sync --locked`（wheel のみ）と `npm ci`（スクリプトなし）に対応し、既存の `.venv` や `node_modules` は上書きしません。環境を削除せず、新しい作業コピーを使ってください。確認カードは完了通知ではありません。ホストからの結果をお待ちください。

## Workspace と Sentry のアカウント確認

再接続でアカウントが変わっても接続 ID が同じ場合があるため、Mikan は個人用 MCP の権限を確認済みのアカウント ID にも限定します。認証情報に検証済み ID がなければ、DM でもう一度ログインしてアカウントを確認してください。OpenConnector の更新が必要な場合は管理者に連絡してください。

**管理者は OpenConnector を先に更新してください。** 処理の完了を待ち、両システムをバックアップし、OC の `0029_expected_accounts.sql` を適用します。旧ワーカーは新しいトークンの制限も無視し得るので、Mikan の更新前に OC の全ワーカーを更新します。ID がメールアドレスの場合もあるため、トークン DB、管理用一覧とバックアップを保護します。

`/openapi.json` の `RuntimeTokenCreateRequest` と `RuntimeTokenSummary` の両方で `expectedAccounts` を確認します。リハーサルで発行時の応答が要求と一致し、同じ接続 ID で別アカウントに切り替えると実行が拒否されることを確認します。他の明示的に許可した認証済み接続は使えますが、このトークンで仮想 `no_auth` 接続は使えません。

起動時に OpenAPI を読み取れない場合や両方のスキーマを確認できない場合、個人用の実行トークンは要求しません。アクセスを復旧後、Mikan を再起動してください。発行前の確認に失敗した場合や拒否したトークンの失効を確認できた場合、そのターンは個人用 MCP なしでチャットを続けます。警告を記録し、制限を外した再試行はしません。失効が不明なら処理を停止します。切り戻す前に処理の完了を待ち、対象トークンを照合して失効させ、対応するバージョンとバックアップを復元します。確認を強制できない版では対象アカウントを切断したままにしてください。

[設定](/ja/configuration/#mcp-servers) と [2.0 アップグレードガイド](/upgrade-2.0.0/) を参照してください。
