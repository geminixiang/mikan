---
title: OCI sandbox
description: 受管 OCI container 與 helper 驗證。
---

```bash
# Run mikan with managed per-conversation containers from the image
# published for this mikan version (ghcr.io/geminixiang/mikan-sandbox:<version>);
# mikan pulls it on start
mikan --sandbox=oci

# Or any other image
mikan --sandbox=oci:docker.io/library/debian:trixie-slim
```

如果你想自行客製 image，也可以本地 build：

```bash
docker build -f deploy/docker/mikan-sandbox.Dockerfile -t mikan-sandbox:latest .
mikan --sandbox=oci:mikan-sandbox:latest
```

這個模式以前叫 `image:<image>`；這種寫法在下一個主要版本之前仍然可用，並會在啟動時輸出棄用警告。

特性：

工具在受管 OCI container 裡執行。已連結的個人憑證不會透過環境變數或檔案進到 sandbox。

受管 container 會唯讀掛載 host 隨套件附的 OCI helper。連線前會驗證 container instance 和 helper，連線 secret 走 stdin，不走 argv。沒有預期 mount 的舊 container 無法啟動 helper。從 1.8.x 升級請看[升級指南](/upgrade-2.0.0/)。

## 容器引擎

mikan 透過 docker 指令集操作容器，nerdctl（containerd）、Podman、Docker 都接受這套指令。不需要指定引擎：mikan 依序檢查 `nerdctl`、`podman`、`docker`，採用第一個 `info` 成功的引擎，並在啟動時記錄。本頁指令中的 `docker` 請換成該引擎。Container 屬於建立它的引擎，所以如果 host 之後啟動了另一個引擎（例如登入時啟動 Podman machine），會建立新的 container，舊引擎的 container 會留著；要固定引擎，在 `~/.mikan/mikan.env` 設定 `CONTAINER_ENGINE`。rootless Podman 需要 host 把 cgroup 的 CPU 與 memory controller 委派給使用者，macOS 上的 Podman machine 已經委派。

在 macOS 上，每個引擎都是在 VM 裡跑 Linux，bind mount 只能掛載 VM 有共享的資料夾；請把 workspace 與 `~/.mikan` 放在家目錄底下。

### 用哪個使用者執行 mikan

沙盒容器沒有任何 Linux capability，因此容器內的 root 只有在自己是 office 目錄的擁有者時才能使用該目錄。在 Linux 上需要符合其一：

- 用 Docker 或 nerdctl，並以 root 執行 mikan；或
- 用 Podman 這類 rootless 引擎，以任意使用者執行 mikan（該使用者會對應到容器內的 root）。

以一般使用者搭配 rootful Docker 無法運作：mikan 會移除剛建立的容器，並回報沙盒無法寫入 office。macOS 上引擎的 VM 共享檔案時不看擁有者，任何使用者都可以。

## 升級沙盒映像

更換 container 後，bind mount 的 workspace 檔案會保留。

1. 升級 mikan 並重新啟動。mikan 啟動時會在背景拉取映像：使用 `--sandbox=oci` 時，拉取為新版 mikan 發佈的映像；使用 `oci:<image>` 時，重新拉取同一個參照，所以 `:latest` 這類會移動的 tag 也會更新。拉取失敗會記錄警告，office 繼續使用本機的映像。
2. 執行中的 container 不會被中斷。container 因閒置而停止後，下一則訊息會用新映像替換它（`docker rm` + `docker run`）。
3. 舊的官方映像上最後一個 container 被替換後，mikan 會刪除該映像。你自己 build 或打 tag 的映像不會被動到。

回滾：執行前一個 mikan 版本（或用 `--sandbox=oci:<image>` 指定前一個映像），讓 container 再被替換一次。

## Mount 與 conversation office

目前對話的 workspace 可讀寫。安裝層級的 `MEMORY.md` 和 `skills/` 唯讀。其他公開 workspace 是工作開始時的唯讀快照，要到下一次工作才看得到更新。私人 workspace 不會分享。

## 容器資源限制

在 `settings.json` 中可設定每個 managed container 的 CPU 與記憶體上限：

```json
{
  "sandbox": {
    "cpus": "0.5",
    "memory": "512m"
  }
}
```

| 欄位             | 說明                             | 範例值           |
| ---------------- | -------------------------------- | ---------------- |
| `sandbox.cpus`   | CPU 核心數上限（浮點數字串）     | `"0.5"`, `"2"`   |
| `sandbox.memory` | 記憶體上限（Docker memory 格式） | `"512m"`, `"2g"` |

- 建立新 container 時，限制直接加進 `docker run` 參數
- 已在執行的 container 會在下次 provision 時透過 `docker update` 立即套用新限制，不需重新建立
- agent 可用內建 `sandbox` tool 查詢或暫時設定目前 conversation 的 CPU / memory limit；這類 override 也會在 container stop 後清除
