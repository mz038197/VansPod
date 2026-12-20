# Local Tool 加入有時間上限的 Auto Approval

**狀態：已實作（Jira VC-20，VC-21–VC-25）。** 日期：2026-12-03。修改 ADR 0013 的「確認」與 Consequences。ADR 0016 修改了適用範圍：讀取 Project Folder 以外的位置也要經過 Local Tool Approval，Secret File 也包含整個資料夾。ADR 0019 把 `use_my_tool` 加入「範圍」。

## Context

ADR 0013 規定 Local Tool Approval 逐筆允許一次或拒絕，沒有全部允許，`bash` 的確認也不能自動允許。實際上，Remote Agent 做一件小事就要執行好幾個指令、寫好幾個檔案。學生每一步都要按，很快就不看內容直接按「允許」。這時確認已經沒有保護作用，只剩下麻煩。

## 決定

- **Auto Approval。** 學生打開後，VansPod 在一段時間內代替學生允許 Local Tool Approval。時間有三個選項：10 分鐘、30 分鐘、直到關閉 Local Tool Access。
- **範圍。** 它屬於一台 Device，同時包含 `bash`、`write_file` 與 `save_image`，對所有 Remote Agent 都有效。學生不能只選其中一種工具，也不能只選一個 Agent。
- **結束。** 時間到、學生按「停止自動允許」、關閉 Local Tool Access，或重新啟動 VansPod，它就結束。它不跨啟動記住。
- **打開前提醒。** 每次打開，學生都要先看一段提醒並按確定。提醒說明網頁或電子郵件可能藏著給 Agent 的指令。
- **排隊中的確認。** 打開時，排隊中的一般確認也一起允許。
- **Auto Approval Exception。** 下面兩種情況，Auto Approval 期間仍要學生逐筆確認：
  - `bash` 指令或 `write_file` 碰到 Secret File。Secret File 與 `read_file` 用同一個定義：`.env`、`.env.*`、`.dev.vars`、`*.pem`、`*.key` 和 SSH 私密金鑰。
  - `bash` 刪除 Project Folder 以外的檔案：`rm` 帶 `-r` 或 `-f`，目標是絕對路徑、`~`、`$HOME` 或 `..` 開頭。
  學生允許或拒絕例外，Auto Approval 都繼續。在例外上按「自動允許」，只會打開 Auto Approval，不會讓那一筆例外通過。
- **在哪裡操作。** 「遠端 Agent」頁面的確認卡片和 Approval Popup 都能打開它。頁面狀態列和系統匣右鍵選單都能停止它。Auto Approval 期間，Approval Popup 只為例外彈出，系統匣圖示換成另一個樣子。
- **不顯示 Secret File 的內容。** Vans 在 2026-12-20 決定，確認視窗和紀錄不顯示 Secret File 的內容（Jira VC-358 的留言）。下面的 `bash` 和 `use_my_tool` 規則是實作時照這個決定補的。不論 Auto Approval 有沒有打開，都是這樣。
  - `write_file` 寫 Secret File 時，Approval Popup、頁面和 Remote Agent Log 都不顯示新舊內容，只顯示路徑和「這是機密檔案，不顯示內容」。新舊內容裡有私密金鑰時也一樣。
  - `bash` 指令提到 Secret File，或輸出裡有私密金鑰時，Remote Agent Log 不留輸出。Agent 仍然收到輸出。
  - `use_my_tool` 的結果裡有私密金鑰時，Remote Agent Log 不留結果。Agent 仍然收到結果。
  - `bash` 指令和 `use_my_tool` 的值照常顯示，因為學生要看得到自己允許了什麼。所以寫在指令或值裡的機密仍然看得到。
- **事後查得到。** Remote Agent Log 把每一筆標成不需確認、學生允許、學生拒絕或 Auto Approval 允許。學生和老師都能找出哪些動作沒有經過學生。

## Considered Options

- **維持逐筆確認**：不採用。理由見 Context。
- **依指令開頭允許**（例如「以後 `python` 開頭的都允許」，像 Claude Code）：不採用。比較安全，但學生要先懂指令才會選。以後可以再加。
- **擋下所有把資料送出去的指令**（`curl -X POST`、`scp`、`git push`）：不採用。課堂上很常用到，而且擋不住：Agent 改用 `python` 或 `node` 一樣送得出去。資料外洩要先拿到機密，所以例外只看 Secret File。
- **擋下 `git remote` 的修改與 `git push --force`**：不採用。老師判斷它們在課堂上常用，擋下來的麻煩比保護大。
- **依 Remote Agent 分開允許**：做不到。vans-mcp-server 轉送工具呼叫時，沒有帶「是哪一個 Agent」。MCP 客戶端自報的名稱可以轉過來，但只能當標籤，不能當身分證明。
- **不設時間上限，或跨啟動記住**：不採用。學生會忘記它還開著。

## Consequences

- ADR 0013 寫的風險現在由學生自己承擔：網頁內容可以誘導 Agent 執行 `bash`，再把結果寄出去。Auto Approval 期間，VansPod 不會攔下這種呼叫，除非它碰到 Secret File。
- 例外規則用文字比對，只擋得住明顯的情況。`cat .e*` 或編碼過的指令就認不出來。真正的保護是時間上限、打開前的提醒，以及事後查得到的 Remote Agent Log。
- Remote Agent Log 要存下每一筆的輸入和 Agent 收到的結果。上面「不顯示 Secret File 的內容」列出的情況不記內容。`save_image` 只記存檔的位置。太長的文字會截斷，而且紀錄只留最新的 200 筆。這屬於「遠端 Agent」頁面的工作，跟這份 ADR 一起做。
