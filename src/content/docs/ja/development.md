---
title: 開発
description: 依存関係のインストール、mikan のビルド、対象を絞ったチェック、ドキュメントのプレビュー、実プラットフォーム E2E suites の実行方法。
---

## ローカルセットアップ

mikan には `Node.js >=24.15.0` が必要です。

```bash
git clone https://github.com/geminixiang/mikan.git
cd mikan
npm install --ignore-scripts
npm run build
```

`--ignore-scripts` なしの `npm install` は、repository の Husky `prepare` hook を実行します。ローカル commit hooks が必要な場合に使用してください。

## リポジトリ構成

| パス                      | 内容                                                                                     |
| ------------------------- | ---------------------------------------------------------------------------------------- |
| `src/`                    | TypeScript ソース。各サブディレクトリには、その中のファイルを説明する `README.md` がある |
| `src/test/`               | Vitest suite。`.config/vitest.config.ts` は `src/test/**/*.test.ts` のみを対象にする     |
| `src/content/docs/`       | このドキュメントサイト（Starlight）と、`ja/`、`zh-cn/`、`zh-tw/` の各ロケール            |
| `src/tsconfig.build.json` | build 用の TypeScript project。root の `tsconfig.json` はエディタ向けツールを対象にする  |
| `.config/`                | ツール設定: Astro、Vitest（unit と E2E）、oxlint、oxfmt                                  |
| `deploy/`                 | デプロイ用アセット: `pm2/`、`docker/`、`examples/`（Slack app manifest）                 |
| `e2e/`                    | 実プラットフォームのエンドツーエンド suite。`npm test` からは除外される                  |
| `docs/adr/`               | アーキテクチャ決定記録                                                                   |
| `scripts/`                | npm scripts から呼び出される保守・検証スクリプト                                         |

## チェック

```bash
npm run dev                  # TypeScript build in watch mode
npm test                     # unit/integration tests (Vitest)
npm run test:coverage        # test coverage report
npm run lint                 # oxlint
npm run fmt:check            # oxfmt check; npm run fmt fixes files
npm run build                # clean dist/、型チェック、emit
npm run knip                 # dependency and export usage
npm run docs:build           # production documentation build
npm run docs:dev             # local documentation server
npm run docs:preview         # preview the built site after docs:build
```

各スクリプトは config を明示的に渡すため（例: `vitest --run --config .config/vitest.config.ts`）、どの working directory から実行しても同じ挙動になります。

対象を絞って実行するには、テストファイルの path を Vitest に渡します：

```bash
npm test -- src/test/office-layout.test.ts src/test/workspace-projection.test.ts
```

開発中は対象を絞った最小のチェックを実行し、pull request の前に lint、format check、tests、build を実行してください。

## Docker を使う office チェック

```bash
npm run test:office:docker
```

このチェックは `npm test` には含まれず、動作する Docker daemon が必要です。office ディレクトリを 2 つ作成し、片方だけをマウントして、書き込みが永続化されることと、シンボリックリンク経由でもマウント外のファイルを読めないことを確認します。コンテナから `wget` で `https://example.com` を取得できることも確認します。`alpine:3.21` 以外のイメージを使うには `MIKAN_OFFICE_TEST_IMAGE` を設定します。`wget` がない場合や取得できない場合はチェックに失敗します。

## ローカル実行

本番環境と開発環境の状態を分けるため、別のホームディレクトリを使います。新規インストールでは `onboard` に workspace を作成させ、デーモンにも同じパスを指定してください：

```bash
dev_home="$HOME/mikan-dev"
mkdir -p "$dev_home"
HOME="$dev_home" ./dist/main.js onboard "$dev_home/workspace"
HOME="$dev_home" ./dist/main.js --env-file "$dev_home/.mikan/mikan.env" --sandbox=oci "$dev_home/workspace"
```

通常の bot モードでは、少なくとも 1 つのプラットフォームの認証情報が一式必要です。`--env-file` よりもシェルの環境変数が優先されるため、テスト用のアカウントを指定していることを確認してください。

その workspace の conversation directory は、生の platform id ではなく office key で命名されます。`HOME="$HOME/mikan-dev" ./dist/main.js office list` は registry — 各 office がどの platform とどの生 conversation id に属するか — を表示します。

## エンドツーエンドテスト

`e2e/` 下の E2E suites は実際のプラットフォーム API を呼び出すため、`npm test` には含まれません（`.config/vitest.e2e.config.ts` を使い、`e2e/**/*.e2e.ts` に一致し、single-forked で実行されます）：

```bash
npm run test:e2e          # all configured platforms
npm run test:e2e:slack    # Slack only
```

承認済みの Slack テスト専用ワークスペースを使い、テスト用デーモンと同じ HOME を指定してください。 [Slack QA](/ja/slack-qa-test-plan/)。
