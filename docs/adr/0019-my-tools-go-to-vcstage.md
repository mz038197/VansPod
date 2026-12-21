# VansPod 把「我的工具」轉給 Project Folder 裡的 VCStage

**狀態：已接受。Vans 在 2026-12-20 同意（Jira VC-333 的留言）。** 日期：2026-12-20。修改 ADR 0013（Local Tool 從 6 個變成 8 個）和 ADR 0014 的「範圍」（Auto Approval 也包含 `use_my_tool`）。工具本身的設計見 vcstage ADR 0006，雲端的部分見 vans-mcp-server ADR 0007。Vans 在 2026-12-21 同意「服務自己讀清單時不記」這一項。

## Context

學生在自己的 VCStage 專案裡做「我的工具」，例如「登記點心」。Remote Agent 在雲端，連不到學生電腦上的 VCStage。VansPod 已經有一條從雲端到這台電腦的路（ADR 0013），所以由它轉給 VCStage。

## 決定

- **新增兩個 Local Tool：`list_my_tools` 和 `use_my_tool`。** VansPod 不認識學生的工具，也不執行它們。它把呼叫轉給 VCStage，再把 VCStage 的回答原樣交回去。
- **只找 Project Folder 裡的 VCStage。** VansPod 讀 Project Folder 的 `.vcstage/connection.key`，拿到連接埠和代碼，再連到 `127.0.0.1`。它不找別的資料夾，也不猜連接埠，所以不會用到別的專案的工具。位址固定是 `127.0.0.1`，不從檔案讀取。
- **找不到 VCStage 時，說明怎麼做。** 確定工具還沒有執行時，例如沒有紙條、連不上、代碼不對，或 `/check` 和清單的回答不對，都回答：「連不到這個資料夾的 VCStage 工具。請確認 VansPod 選的是 VCStage 資料夾，再重新執行 `uv run app`。還是不行時，請看終端機的訊息。」這句話也適用於 VCStage 開著、但工具部分沒有啟動，或 VCStage 版本太舊的情況。錯誤代碼是新的 `vcstage_not_running`。送出執行的要求以後，如果斷線、等太久，或回答不是預期的 JSON，就回答 `failed`，並說明工具可能已經做了一部分，不可以自己再試一次。
- **代碼不外流。** VansPod 自己不把代碼放進 Remote Agent Log、錯誤訊息或給 Agent 的回答。`bash` 指令或學生的工具讀紙條時例外：Agent 會收到代碼。指令寫出紙條的檔名時，Remote Agent Log 不留輸出。VansPod 認不出 `cat .vcstage/*` 這類寫法，也不知道工具讀了紙條。這兩種情況在 Auto Approval 期間不會問學生，代碼也會留在 Remote Agent Log。檔名以 `.key` 結尾，所以它已經是 Secret File：`read_file` 不讀它，指令或 `write_file` 提到它時是 Auto Approval Exception。測試要固定這件事。
- **使用前先請 VCStage 檢查。** 每次 `use_my_tool`，VansPod 先呼叫 VCStage 的 `/check`，它不執行工具。
  - 找不到工具或缺少值時，VansPod 直接把 VCStage 的回答交給 Agent，不打擾學生。VansPod 對轉送站仍然回 `ok: true`，VCStage 的回答放在 `result`。
  - 檢查通過時，VCStage 回答中文名稱和每個值的中文說明。VansPod 不讀工具的程式。
  - 執行時 VCStage 會再檢查一次，因為檔案可能已經改了。
- **確認。** Vans 在 2026-12-20 選擇：每次都先問，打開「自動允許」後就不再問。
  - `list_my_tools` 不用確認。它只讀取清單，不執行學生的工具。
  - 每次 `use_my_tool` 都要經過 Local Tool Approval。Auto Approval 期間，VansPod 代替學生允許。
  - Approval Popup 顯示檢查時拿到的中文：「使用工具：登記點心（order_snack），名字：小明，點心：雞蛋糕」。
- **Remote Agent Log 顯示學生工具的中文名稱和英文名字，** 例如「登記點心（order_snack）」。名稱來自上面的檢查。紀錄不只顯示 `use_my_tool`。找不到工具時，只顯示 Agent 填的名字。VCStage 的回答裡 `ok` 是 false 時，這一筆標成失敗。
- **服務自己讀清單時，不記進 Remote Agent Log。** vans-mcp-server 會把學生的工具直接放上平台的工具清單，所以它會自己送 `list_my_tools` 來讀清單。紀錄最多留 200 筆，平台常讀清單時，會擠掉真正的呼叫。
  - 這種呼叫的訊息多一個標記 `list_refresh: true`，放在 `arguments` 外面，所以 Agent 不能自己填。
  - 只有 `tool` 是 `list_my_tools`，而且標記是 `true` 時，VansPod 才不記。被拒絕或失敗時也不記。回答的內容不變。
  - Agent 自己呼叫 `list_my_tools` 時沒有標記，照常記。`use_my_tool` 和其他 Local Tool 一律照常記，有標記也一樣。
  - 測試要固定這三種情況：有標記的 `list_my_tools` 不記、沒有標記的 `list_my_tools` 會記、有標記的 `use_my_tool` 會記。
- **取消。** 轉送站送來 `cancel`，或 VansPod 和轉送站斷線時，VansPod 收起等待中的確認，並中斷和 VCStage 的連線。轉送站在等太久，或平台不再等這次呼叫時，送 `cancel`。等太久是指：Agent 的呼叫是 300 秒，服務自己讀清單是 12 秒。工具可能已經做了一部分。VCStage 最多讓工具執行 30 秒。

- **學生在 VCStage 按「停止」（VC-410）。** 2026-12-21 在平台上測試時，停止後約 70 秒內，轉送站沒有收到取消，確認一直開著（VC-406）。所以 VansPod 自己問 VCStage：
  - `/check` 通過時，VCStage 的回答有 `call_id`。等學生決定時，VansPod 每 0.5 秒用它問一次 VCStage 的 `/stopped`。
  - VCStage 回答停止了，VansPod 就只收起那一個確認，工具不執行。其他的確認照常等。兩個等待中的呼叫有一樣的工具和值時，VCStage 分不出來，所以兩個都算停止。VCStage 不認識 `call_id` 時，例如重新啟動以後，也回答停止了。Remote Agent Log 記為「Agent 取消了」。
  - VansPod 執行時，把 `call_id` 放在 `_meta` 的 `vcstage/call_id`。VCStage 會拒絕已經停止的呼叫，所以學生剛好在這 0.5 秒內按「允許」，工具也不執行。
  - 舊的 VCStage 不給 `call_id`，VansPod 就不問。問不到或回答不對時，確認留著。
  - 已經開始執行的工具會做完。

## Considered Options

- **VansPod 自己讀工具檔案，找出中文名稱**：不採用。讀檔案的規則就要寫兩份。
- **VansPod 自己執行 `tools/` 裡的檔案**：不採用。檢查、清單和執行的規則就要寫兩份，而且 Vans 決定 MCP server 放在 VCStage 裡。
- **清單的讀取全部不記**：不採用。Agent 自己看清單，也是 Agent 做的事，學生要看得到。
- **連到固定的連接埠 8790**：不採用。同時開兩個 VCStage 時，可能用到另一個專案的工具。
- **都不確認**：不採用。工具是一段 Python，可以刪檔案，也可以連網路。
- **只有會改資料的工具才確認**：不採用。「會不會改資料」是 AI 寫的標明，可能寫錯。

## Consequences

- VansPod 不用為這條路多開本機 Port，也不用 Tunnel（ADR 0013）。開連接埠的是 VCStage，而且只有這台電腦連得到。
- 工具是 Python，所以它能讀取 Secret File，VansPod 看不到。Auto Approval Exception 只檢查 `bash` 和 `write_file`，擋不住工具裡的程式。
- 沒打開 Auto Approval 時，查詢類的工具也要學生按一次。
- 學生最多有 2 分鐘可以決定。Agent Builder 最多等多久，還沒有量過。平台先放棄，但轉送站沒有收到取消時，VansPod 不知道，學生仍然可能允許一個沒有人在等的呼叫。避免重複執行的備案見 vans-mcp-server ADR 0007。
- 舊版 VansPod 不認識 `list_refresh`，會照常回答，只是紀錄會多幾筆。
- 學生要使用新版 VansPod。舊版收到這兩個工具時，會回答 `unknown_tool`，並請學生更新。
