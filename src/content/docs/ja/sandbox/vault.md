---
title: 個人アカウント
description: DM で OpenConnector の個人アカウントを管理します。
---

[SSH プロジェクト](/ja/sandbox/ssh-projects/)を設定した Slack DM では以下の連携手順ではなく接続先のアカウントを使います。`/pi-login forget <service>` は管理対象の連携だけを解除します。

個人アカウントは任意です。チャット、ワークスペースのファイル、リマインダーに OpenConnector は不要です。 [OpenConnector: `OPENCONNECTOR_ENDPOINT`, `OPENCONNECTOR_ADMIN_TOKEN`, `LINK_URL`](/sandbox/vault/#enable-personal-accounts)

Slack の DM で「GitHub にログインしたい」と伝えるか、個人用 OAuth が設定された別のサービス名を伝えると、Mikan が本人用のログインボタンを送れます。ブラウザーで認可した後、元の会話に戻ってアカウントを確認し、承認またはキャンセルします。ボタンの送信を確認できない場合は DM の案内に従ってください。認証情報やログインリンクをチャットに貼り付けないでください。

Sentry が数値のユーザー ID を返した場合は、確認前に照合してください。Workspace や Sentry の確認済みアカウントが 1 件なら、接続名を省略できます。候補が複数なら明示してください。連携手続き中は個人用ツールが一時停止する場合があります。期限切れ後は他の確認済みサービスを再び利用できます。期限切れのアカウントは有効になりません。管理者が用意した接続に署名済みの別名がない場合は、`default` でも接続名を明示してください。

条件を満たす GitHub の依頼だけが自動的に続行されます。たとえば、非公開リポジトリのクローンと環境構築を依頼すると、GitHub の確認後にクローンし、[非公開パッケージ](#artifact-registry)用に Google Cloud へのログインを案内できます。DM のコンピューターから読み取れる範囲を確認してから Cloud と連携し、同じスレッドで「セットアップを続けて」と返信してください。クローンは繰り返しません。

サービス名を省くと、認可を開始せずにローカルで設定済みの OAuth サービスを確認できます。[GitHub の設定と接続手順（英語）](/sandbox/vault/#configure-a-provider-oauth-app)

DM で Slack は `/pi-login`、Discord と Telegram は `/login` を使い、サービス名を付けて接続します。Slack の `/pi-login forget <service>`、Discord と Telegram の `/login forget <service>` は Mikan のアクセスだけを解除します。チームの OpenConnector に残る接続を削除したい場合は管理者に依頼してください。個人アカウントを利用できない場合は `/login` に表示されます。リンクは本人専用で、有効期限が短く、1 回だけ使えます。他人のリンクは開かないでください。プロバイダーがアカウント情報を返した場合は DM で確認できます。

個人用 MCP の操作が終わった時点で連携アカウントを確認できない場合、Mikan は結果を破棄します。操作自体は完了している可能性があるので、再試行する前にサービス側で結果を確認してください。

DM の連携トークンはファイルや環境変数で sandbox に渡されません。対応する OpenConnector なら [GitHub](/ja/oauth/github/) 連携後に DM で `git` と `gh` も利用できます。チャンネルに連携は引き継がれません。従来の vault や任意の環境変数は個人アカウントには引き継がれません。

有効な personal vault の初回起動時に署名鍵が作られます。`~/.mikan/personal-vault/` と一緒に安全にバックアップしてください。鍵を失うと古い grant が隔離され、新しい鍵が作られます。DM の `/login` で再接続してください。

## Google Cloud MCP

エージェントが Cloud のツールを使うには、[Google Cloud MCP](/ja/oauth/google-cloud-sdk/#google-cloud-mcp) に別途ログインします。Slack DM で本人から届いたメッセージへの応答に限り、書き込みも可能です。パッケージの権限とは別にアカウントを検証します。

## Artifact Registry

Google Artifact Registry を設定済みのプロジェクトなら、Slack の個人 DM で `uv` や `npm` をそのまま使えます。GitHub との連携は不要です。

**確定する前に：** Google Cloud との連携中は、DM のコンピューター上の全プロセスが、管理者が個別に許可し、かつ自分のアカウントでアクセスできるリポジトリからパッケージを読み取れます。他のプロジェクト、ビルドフック、インストールスクリプト、バックグラウンドプロセスも対象です。インストールごとの承認はありません。チャンネルにはこの権限は付与されず、Google の OAuth トークンはサンドボックスに渡されません。

### 非公開パッケージのインストール

1. 本人確認済みの Slack DM で「Google Cloud にログインしたい」と伝えるか、`/pi-login google_cloud` を送ります。ブラウザーで認可した後、元の DM でアカウントを確かめて連携を確定します。インストールごとに承認が必要だった頃に連携した場合は、`/pi-login google_cloud` を送って再度確認してください。
2. 同じスレッドで、プロジェクトのディレクトリと実行したい操作を返信します。連携すると読み取りが可能になりますが、前の依頼は自動では再開されません。
   - **Python:** 「`scratch/demo` で `uv lock` の後に `uv sync --locked --extra web --group dev` を実行して」。extra とグループの名前はプロジェクトに合わせてください。既存の `.venv` で何度でも同期できます。
   - **npm:** 「`scratch/app` で `npm install` を実行して」。ロックファイルに従ってクリーンインストールするなら `npm ci` を使います。既存の `node_modules` は先に削除されます。

OpenConnector 経由で取得できるのは Python の simple インデックスと wheel、npm のパッケージメタデータと tarball です。Python のソース配布物には対応していません。別ファイルの `.whl.metadata` は取得できるとは限りません。

`401` だけでは連携状態は分かりません。`/pi-login` の表示、プロジェクトのレジストリ URL、リポジトリの権限を確認してください。

この連携では、`gcloud` へのログイン、Application Default Credentials の作成、Cloud 全般へのアクセスはできません。管理対象のレジストリと同じホスト名に直接ログインする場合は、**先に `/pi-login forget google_cloud` で連携を解除**してください。Mikan 経由の新たな読み取りは停止しますが、ダウンロード済みのファイルやキャッシュは削除されません。

### リポジトリの形式を調べる

「`projects/acme-lab/locations/us-central1/repositories/tools` は npm と Python のどちらですか？」と尋ねます。プロジェクト番号やドメイン付き ID ではなく、標準のプロジェクト ID を使ったリソースのフルネームを指定してください。この照会で取得できるのはリポジトリの名前と形式だけです。

[管理者向け設定（英語）](/sandbox/vault/#operator-setup)：`google_cloud` の `extra.garRepositories`（パッケージ取得）と `extra.garReadRepositories`（名前と形式の照会）は独立しています。各リストにリポジトリの正確な HTTPS ルートを末尾の `/` や `/simple` なしで 1 行に 1 件ずつ登録します。空欄ならその操作はできません。Google IAM の権限も必要です。

## Workspace と Sentry のアカウント確認

再接続でアカウントが変わっても接続 ID が同じ場合があるため、Mikan は個人用 MCP の権限を確認済みのアカウント ID にも限定します。認証情報に検証済み ID がなければ、DM でもう一度ログインしてアカウントを確認してください。OpenConnector の更新が必要な場合は管理者に連絡してください。

**管理者は OpenConnector を先に更新してください。** 処理の完了を待ち、両システムをバックアップし、OC の `0029_expected_accounts.sql` を適用します。旧ワーカーは新しいトークンの制限も無視し得るので、Mikan の更新前に OC の全ワーカーを更新します。ID がメールアドレスの場合もあるため、トークン DB、管理用一覧とバックアップを保護します。

`/openapi.json` の `RuntimeTokenCreateRequest` と `RuntimeTokenSummary` の両方で `expectedAccounts` を確認します。リハーサルで発行時の応答が要求と一致し、同じ接続 ID で別アカウントに切り替えると実行が拒否されることを確認します。他の明示的に許可した認証済み接続は使えますが、このトークンで仮想 `no_auth` 接続は使えません。

起動時に OpenAPI を読み取れない場合や両方のスキーマを確認できない場合、個人用の実行トークンは要求しません。アクセスを復旧後、Mikan を再起動してください。発行前の確認に失敗した場合や拒否したトークンの失効を確認できた場合、そのターンは個人用 MCP なしでチャットを続けます。警告を記録し、制限を外した再試行はしません。失効が不明なら処理を停止します。切り戻す前に処理の完了を待ち、対象トークンを照合して失効させ、対応するバージョンとバックアップを復元します。確認を強制できない版では対象アカウントを切断したままにしてください。

[設定](/ja/configuration/#mcp-servers) と [2.0 アップグレードガイド](/upgrade-2.0.0/) を参照してください。
