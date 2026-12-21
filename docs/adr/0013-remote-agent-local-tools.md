# Remote Agent 透過雲端轉送使用學生電腦的 Local Tool

**狀態：已實作（router #166，ticket #174–#179）。** 日期：2026-12-01。「確認」、「Local Tool Approval 與 ADR 0003 的差別」與 Consequences 的第一點，已由 ADR 0014（Auto Approval）修改。「範圍」已由 ADR 0016（Local Tool 可以使用整台電腦的檔案）修改。ADR 0019 加入 `list_my_tools` 和 `use_my_tool`。Remote Agent 的定義見 `GLOSSARY.md`。

## Context

課堂用的 Remote Agent 在雲端執行，連不到學生電腦。老師希望 Remote Agent 也能在學生電腦上讀寫檔案、執行指令，而且讓學生看得到 Agent 每一步選了哪個工具。ADR 0002 刻意讓 Discord Agent 由本機主動連出，不使用 Tunnel、反向代理或獨立控制平面。這次要讓雲端把工具呼叫送回學生電腦，所以是 ADR 0002 的例外。

## 決定

- **通道。** 學生打開 Local Tool Access 後，VansPod 主動用 WebSocket 連到 vans-mcp-server，帶著 Classroom API Key。vans-mcp-server 把 Remote Agent 的 Local Tool 呼叫，轉給同一位學生、同一個 Class Session 的 Device。不開本機 Port，不用 Tunnel。轉送站的細節見 vans-mcp-server 的 ADR 0005。
- **自己做工具，不交給本機 Coding Agent。** Local Tool 有 6 個：`local_status`、`list_files`、`read_file`、`write_file`、`bash`、`save_image`。`save_image` 把生成的圖片存進 Project Folder 的 `images/`。Remote Agent 的 LLM 自己決定每一步，學生在 Remote Agent 看得到完整的 ReAct 循環。
- **確認。**
  - 不用確認：`local_status`、`list_files`、`read_file`。讀取不碰機密檔案，例如 `.env`、`.dev.vars` 和私密金鑰。
  - 要確認：`write_file`、`bash`、`save_image`。ADR 0014 修改：Auto Approval 期間，VansPod 代替學生允許，例外除外。
- **範圍。** 工具只用在 Project Folder。沒選 Project Folder 時，`local_status` 照常回答，但 `project_folder` 是 null，並附上一段說明；其他 Local Tool 都拒絕。`bash` 從 Project Folder 開始執行，但沒辦法限制它走出去。真正的保護是 Local Tool Approval。
- **`bash`。** 用 Git Bash 執行。Environment Install 已經裝了 Git。每個指令最多 60 秒，輸出超過 3 萬字就截斷。頁面上有停止按鈕。Remote Agent 的每個 Local Tool 呼叫都記錄在 Remote Agent Log。vans-mcp-server 自己讀「我的工具」清單時不記（ADR 0019）。和 Prompt Capture 一樣，關掉 VansPod 就不留。
- **開關。** 只有學生能打開 Local Tool Access，老師沒有開關。每次啟動 VansPod 都是關閉。學生可以在 VansPod 頁面切換，也可以在系統匣圖示的右鍵選單切換。打開時，系統匣圖示會換一個樣子。
- **Local Tool Approval 與 ADR 0003 的差別。** 規則一樣是逐筆允許一次或拒絕，沒有全部允許（ADR 0014 修改：加入有時間上限的 Auto Approval）。不同的是**有時間上限**：預設 2 分鐘，從這一筆顯示給學生時開始算，時間到就視為拒絕。原因是 Remote Agent 等一個工具回應的時間有限，ACP 的呼叫方沒有這個限制。2 分鐘會在測出 Remote Agent 的上限後調整。
- **Approval Popup。** 確認面板從系統匣圖示上方自動彈出，用 `tray.ps1` 同一套 WinForms 做。它一次只顯示一筆，不搶鍵盤，也沒有預設按鈕。VansPod 頁面也可以按，先按的生效。頁面上，太長的內容只先顯示前 10,000 個字元。學生按「顯示全部」，就看得到完整的內容，再決定允許或拒絕。ADR 0014 修改：`write_file` 寫 Secret File 時，不顯示內容。

## Considered Options

- **交給本機 Coding Agent（`ask_local_agent`）**：不採用。大部分機制 VansPod 已經有了，例如 ACP、ACP Approval 和 Session，但 Remote Agent 只看得到最後結果，學生看不到每一步。這個做法留到教 Multi-Agent 時再考慮。
- **Tunnel（ngrok、Cloudflare Tunnel）**：不採用。網址外流，任何人都能控制學生電腦。
- **只有 `run_python`，不給 `bash`**：不採用。老師要讓 Agent 能裝套件、執行任何指令。有了 `bash`，`run_python` 也就拿掉了。
- **Windows 通知加按鈕**：不採用。按鈕被按下時要透過 `vanspod://` 網址通知 VansPod，但任何網頁都能打開這種網址。另外，勿擾模式也會把通知藏起來。
- **桌面上的法鬥超人**：不採用。老師希望不要在桌面上留下東西。
- **老師也要有開關**：不採用。這是學生自己的電腦，由學生決定。

## Consequences

- 網頁內容可能藏著給 Agent 的指令。同一個 Agent 如果也有網路搜尋和 Gmail，可能被誘導執行 `bash` 或讀取檔案，再把內容寄出去。所以 `bash` 的確認不能自動允許，`read_file` 也不能讀機密檔案。ADR 0014 修改：學生可以打開有時間上限的 Auto Approval，自己承擔這個風險；碰到 Secret File 的呼叫仍要確認。
- VansPod 只支援 Nickname Redeem。學生在 Remote Agent 的 MCP 授權頁面也要選暱稱，並輸入和 VansPod 一模一樣的暱稱（大小寫算數）。用 Google 登入的話，router 會當成另一位學生，就找不到這台電腦。
- 排在後面的確認，可能在學生看到之前，Remote Agent 就已經不再等了。
