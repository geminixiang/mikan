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

[設定](/ja/configuration/#mcp-servers) と [2.0 アップグレードガイド](/upgrade-2.0.0/) を参照してください。
