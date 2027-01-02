---
title: 開發
description: 安裝依賴、建置 mikan、執行聚焦檢查、預覽文件，以及執行真實平台 E2E suites。
---

## 本機設定

mikan 需要 `Node.js >=24.15.0`。

```bash
git clone https://github.com/geminixiang/mikan.git
cd mikan
npm install --ignore-scripts
npm run build
```

未加 `--ignore-scripts` 的 `npm install` 會執行 repository 的 Husky `prepare` hook。需要本機 commit hooks 時再使用。

## Repository 佈局

| 路徑                      | 內容                                                                     |
| ------------------------- | ------------------------------------------------------------------------ |
| `src/`                    | TypeScript 原始碼；每個子目錄都有自己的 `README.md` 說明其中的檔案       |
| `src/test/`               | Vitest suite。`.config/vitest.config.ts` 只納入 `src/test/**/*.test.ts`  |
| `src/content/docs/`       | 這個文件站台（Starlight），以及 `ja/`、`zh-cn/`、`zh-tw/` 語系           |
| `src/tsconfig.build.json` | build 使用的 TypeScript project；根目錄的 `tsconfig.json` 供編輯器工具用 |
| `.config/`                | 工具設定：Astro、Vitest（unit 與 E2E）、oxlint、oxfmt                    |
| `deploy/`                 | 部署資產：`pm2/`、`docker/` 與 `examples/`（Slack app manifest）         |
| `e2e/`                    | 真實平台的端對端 suites，不包含在 `npm test` 中                          |
| `docs/adr/`               | 架構決策紀錄                                                             |
| `scripts/`                | 由 npm scripts 呼叫的維護與驗證腳本                                      |

## 檢查

```bash
npm run dev                  # TypeScript build in watch mode
npm test                     # unit/integration tests (Vitest)
npm run test:coverage        # test coverage report
npm run lint                 # oxlint
npm run fmt:check            # oxfmt check; npm run fmt fixes files
npm run build                # 清理 dist/、type check 並輸出
npm run knip                 # dependency and export usage
npm run docs:build           # production documentation build
npm run docs:dev             # local documentation server
npm run docs:preview         # preview the built site after docs:build
```

每個 script 都會明確傳入自己的 config（例如 `vitest --run --config .config/vitest.config.ts`），因此不論從哪個工作目錄執行，行為都相同。

把測試檔案路徑傳給 Vitest，就能只跑指定範圍：

```bash
npm test -- src/test/office-layout.test.ts src/test/workspace-projection.test.ts
```

開發時先執行範圍最小的相關檢查，提交 pull request 前再執行 lint、format check、tests 與 build。

## 以 Docker 執行的 office 檢查

```bash
npm run test:office:docker
```

這項檢查不屬於 `npm test`，需要可運作的 Docker daemon。它會建立兩個 office 目錄，只掛載其中一個，確認寫入的內容會保留，而且無法透過符號連結讀取未掛載的檔案。容器還必須能用 `wget` 取得 `https://example.com`。若要使用 `alpine:3.21` 以外的映像，請設定 `MIKAN_OFFICE_TEST_IMAGE`。缺少 `wget` 或請求失敗都會讓檢查失敗。

## 本機執行

使用獨立的家目錄，以免開發環境覆寫正式環境的狀態。全新安裝時，讓 `onboard` 建立 workspace，啟動 daemon 時指定相同路徑：

```bash
dev_home="$HOME/mikan-dev"
mkdir -p "$dev_home"
HOME="$dev_home" ./dist/main.js onboard "$dev_home/workspace"
HOME="$dev_home" ./dist/main.js --env-file "$dev_home/.mikan/mikan.env" --sandbox=oci "$dev_home/workspace"
```

正常 bot 模式至少需要一組完整的平台憑證。shell 中的環境變數優先於 `--env-file` 中的同名變數，請確認使用的是測試帳號。

該 workspace 中的對話目錄是以 office key 命名，而不是原始平台 id。`HOME="$HOME/mikan-dev" ./dist/main.js office list` 會印出 registry——每個 office 屬於哪個平台與哪個原始 conversation id。

## 端對端測試

`e2e/` 下的 E2E suites 會呼叫真實平台 API，且不包含在 `npm test` 中（它們使用 `.config/vitest.e2e.config.ts`，比對 `e2e/**/*.e2e.ts` 並以 single-fork 執行）：

```bash
npm run test:e2e          # all configured platforms
npm run test:e2e:slack    # Slack only
```

使用經核准的 Slack 專用測試工作區，並與測試 daemon 使用相同的 HOME。參閱 [Slack QA](/zh-tw/slack-qa-test-plan/)。
