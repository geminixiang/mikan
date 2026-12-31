---
title: Google Cloud
---

自分の Slack DM で Google Cloud との連携を依頼するか、`/pi-login google_cloud` を送ります。確定する前に、アカウントと [Artifact Registry のアクセス範囲](/ja/sandbox/vault/#artifact-registry)を確認してください。連携中は **その DM のコンピューター上の全プロセス** が、管理者の許可したリポジトリからパッケージを読み取れます。インストールごとの承認はありません。

この連携では Cloud 全般へのアクセスは許可されず、`gcloud` へのログインや Application Default Credentials の設定も行いません。`/pi-login forget google_cloud` で新たな読み取りを停止できます。ダウンロード済みのファイルやキャッシュは残ることがあります。

この連携で Cloud Logging、Cloud Run のサービス設定、IAM ポリシーは参照できません。MCP 検索が空でも IAM 権限の有無は判断できません。

[個人アカウント](/ja/sandbox/vault/)と[2.0 アップグレード](/upgrade-2.0.0/)を参照してください。
