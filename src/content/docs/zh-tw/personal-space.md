---
title: 2.0 個人工作空間與常見問題
description: 在 DM 重新連結帳號、搬移排程，以及遇到錯誤時可以做什麼。
---

以下連結步驟不適用於綁定 [SSH 專案](/zh-tw/sandbox/ssh-projects/)的 Slack 私訊。請使用遠端電腦上的帳號。`/pi-login forget <service>` 只解除受管理帳號的連結。

## 升級後，先到 DM 重新登入

1. 在 Slack 開啟你和 mikan 的一對一 DM，不是群組 DM，也不是頻道。在 Slack 執行 `/pi-login`（Discord 用 `/login`）。
2. 用 `/pi-login <服務>` 連結要用的帳號，例如 `/pi-login github`。舊版的登入不會沿用；換平台或換到另一個安裝也要從該處的 DM 重新連結。服務沒開放的話，連結帳號也不會新增那項操作。
3. 只開你自己收到的登入連結。連結有時效，只能用一次。在瀏覽器完成授權後，回原本的 DM 核對 mikan 顯示的帳號。是你要用的帳號，才在同一個 DM 照收到的 `confirm` 指令確認；瀏覽器顯示完成，還不代表帳號已啟用。若沒有身分可核對或帳號不對，不要確認；用 `/pi-login forget <服務>` 解除，再重新連結。解除的是 Mikan 的使用權；帳號連線仍留在團隊的 OpenConnector，要刪除時可請管理員處理。

不要把 token、API key 或登入連結貼到 Slack。透過 App 代發的 Slack 訊息也不能當成你本人啟動個人工作；請直接在 DM 輸入訊息或使用原生指令。

## DM、頻道和排程有什麼差別？

| 在哪裡工作             | 可以用什麼                                                                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 你和 mikan 的一對一 DM | 用自己的 workspace，以及已連結帳號所支援的操作。遺失授權就從這個 DM 重新連結。                                              |
| 頻道或群組 DM          | 不沿用 DM 登入。預設使用管理員綁定的團隊權限。若在共用電腦另行登入，其他成員也可能使用該帳號。需要個人權限的工作請移到 DM。 |
| DM 排程或背景工作      | 把需要個人帳號的排程建在你自己的 DM。它留在原本的 DM，不會因為誰最後發訊息而改用別人的帳號。                                |
| 頻道排程               | 可以做不需要個人權限的工作，不會因為你在 DM 登入就能讀私人資料。舊排程也不會自動變成個人排程。                              |

只要改時間，請直接修改[原本的排程](/zh-tw/events/)，不必刪除重建。即使在 DM 也預設建立一般 Office 事件，修改時不會加上個人權限。若要把頻道排程搬到 DM，先確認舊排程已停用，再到 DM 說明需要的個人帳號、時間與時區。若無法管理原本的排程，請管理員先停掉它。

## 在 DM push 到 GitHub

在你的一對一 DM 執行 `/pi-login github` 並確認帳號。從下一則訊息開始，`git` 和 `gh` 就能直接使用，不需要其他設定，也不要把 PAT 加到 remote URL、貼到對話，或執行 `gh auth login`。

請 mikan 推送時，說清楚 repo 和 branch；若要開 PR，也說清楚目標 branch。先看 diff 並跑測試。如果登入後仍不能用，請管理員確認 OpenConnector 是否支援 Git over HTTPS。

連線是綁在這個 DM 的 sandbox，不等於每條 `git` 或 `gh` 指令都會另跳確認。因此只在你的 DM 執行你信任、也確定要改動的 repo。碰到 push 或開 PR 的結果不明時，先去 GitHub 檢查分支或 PR 是否已經存在，再決定要不要重試。

## 看到錯誤，接下來怎麼做？

| 看到的訊息或狀況                                                                                       | 接下來做什麼                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `This conversation's model isn't available.`                                                           | 用 `/pi-model` 選另一個模型，再重送原請求。如果沒有可選模型，請管理員檢查部署。                                                                                                                                                                                                         |
| `Couldn't start. Try again once.`                                                                      | 等一下再重試一次。若一直出現，告訴管理員發生時間、平台和你剛用的指令，不要貼連結或 token。                                                                                                                                                                                              |
| `Run /pi-login in your DM with me.`（Discord 是 `/login`）                                             | 目前在頻道或其他共享對話。開一對一 DM 再執行，不要在頻道貼登入連結。                                                                                                                                                                                                                    |
| 沒收到登入連結，或 `Personal action unavailable`                                                       | 在原本的 DM 確認服務指令、帳號和操作是否開放。還沒連結就執行 `/pi-login <服務>`。已確認連結仍不能用，請管理員確認該操作是否支援；不一定是帳號過期。                                                                                                                                     |
| `Personal accounts are unavailable.` 或 `Couldn't start … login on this installation.`                 | 這個部署目前不能開啟個人帳號登入。請管理員檢查 OpenConnector 或該服務的設定；不用換帳號一直重試。                                                                                                                                                                                       |
| `No matching account confirmation is pending in this DM.`                                              | 舊的確認已失效，從同一個 DM 重新執行 `/pi-login <服務>`，再核對新的帳號。                                                                                                                                                                                                               |
| `Unsupported personal service.`                                                                        | 看 DM 回覆列出的服務，改用支援的服務；不用反覆試同一個指令。                                                                                                                                                                                                                            |
| `Disconnect is pending` 或 `Account setup or disconnect could not be confirmed.`                       | 帳號的連結或解除還沒確認，不要重送寫入操作。請管理員檢查連線狀態。                                                                                                                                                                                                                      |
| `OpenConnector refused the action`                                                                     | 確認已連結正確帳號，且帳號能在原服務直接存取該資源。若錯誤是連線不存在或失效，回 DM 重新連結。`connection_not_found` 可先重新連結；`action_not_allowed`、`action_blocked` 或 `unknown_action` 要請管理員確認是否開放。`invalid_input`、資料太大或要求已取消時，縮小範圍後再送新的請求。 |
| `OpenConnector did not confirm the action outcome` 或 `Prior dispatch may have occurred; not retrying` | 結果不明，不代表沒執行。先到原服務確認是否已完成，尤其是送出、留言或建立資料，不要直接再送一次。                                                                                                                                                                                        |
| GitHub `401` 或 `Reconnect GitHub in your DM.`                                                         | 回同一個 DM 執行 `/pi-login github`，等確認後重新提出工作。還是出現 `GitHub access unavailable` 的話，請管理員確認 OpenConnector 是否支援 Git over HTTPS。                                                                                                                              |
| `Personal GitHub access is only available in your verified DM.`                                        | 改到你本人和 mikan 的一對一 DM。頻道、群組 DM 及外部程式代發的訊息不能取得個人 GitHub 權限。                                                                                                                                                                                            |
| `GitHub could not find this (404)`                                                                     | 先確認名稱，以及你連結的帳號在 GitHub 上看得到它。GitHub 對「不存在、你看不到、App 碰不到」回的是同一個結果，mikan 分不出來。這個訊息不代表要重新登入。                                                                                                                                 |
| `GitHub refused this request (403)`                                                                    | 連結的帳號可能沒有這項權限，或 repo 已封存、被組織限制。到 GitHub 確認。                                                                                                                                                                                                                |
| `GitHub is not answering right now.`（503）                                                            | 稍後再試。若先前的寫入結果不明，先到 GitHub 核對，未確認前不要重送。                                                                                                                                                                                                                    |
| `Not supported through sandbox egress.`、重新導向遭拒，或 GitHub `502`                                 | 確認 remote 是正確的 GitHub HTTPS repo，不是 SSH 或其他 host。沒開放的操作改用已支援的工具，或在自己的電腦完成；若可能已寫入，先核對 GitHub 上的結果。                                                                                                                                  |
| mikan 沒讀到附件，或沒收到它說要傳的檔案                                                               | 在同一個對話重新上傳一份較小、檔名簡單的檔案，再說要處理哪一份。收到輸出檔以前不要當成已送達。若 DM 無法回傳檔案，先請 mikan 留在該 DM 的 workspace，再用 `/pi-desktop` 打開；無法開 desktop 時請管理員協助。                                                                           |
| 登入頁顯示 `404`、`410`，或顯示連結已過期／用過                                                        | 回原本 DM 重新執行 `/pi-login <服務>`。如果是 `400`、`403` 或 `503`，也用新的個人連結重試一次；持續失敗就請管理員檢查服務，不要把連結或 key 轉貼給他。                                                                                                                                  |
| Session、desktop 或 admin 連結失效／斷線                                                               | 桌面只是斷線時，先按 `Reconnect`。連結已失效就回原本的對話重跑對應指令：Slack 用 `/pi-session`、`/pi-desktop` 或 `/pi-admin`（admin 在自己的 DM）。拿到新連結再開，不要改舊網址的 token，也不要貼到頻道。                                                                               |

需要協助時，提供錯誤文字、時間、平台，以及發生在 DM 還是頻道。不要附上授權畫面中的網址、帳號密鑰或私人附件。
