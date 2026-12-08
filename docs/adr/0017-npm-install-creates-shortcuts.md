# npm 安裝自動建立 VansPod 捷徑

**狀態：已實作。** 日期：2026-12-08。修改 ADR-0008「學生可自行建立桌面捷徑」：exe 版不變，npm 版改由安裝自動建立捷徑。

## Context

npm 版的程式在 npm 全域資料夾（通常是 `%APPDATA%\npm\node_modules\vanspod`），學生找不到它，只能開終端機執行 `vanspod`。exe 是學生自己放的檔案，學生知道它在哪裡，所以可以自己建立捷徑。老師希望 npm 版也像 exe 一樣可以雙擊開啟。

## 決定

- **只有 npm 版**：exe 版維持 ADR-0008，不自動建立捷徑。
- **在 `postinstall` 建立**：一個在桌面，一個在開始功能表（`%APPDATA%\Microsoft\Windows\Start Menu\Programs`）。開始功能表的捷徑讓學生可以用 Windows 搜尋找到 VansPod。桌面位置以 Windows 回傳的路徑為準，所以 OneDrive 重新導向的桌面也可以用。
- **捷徑內容**：目標是登記時的 `node.exe`，參數是 `<套件>\bin\vanspod.cjs start`，圖示是套件內的 `media/brand-icon.ico`，視窗為最小化。這樣不經過 `vanspod.cmd`，也不會留下一般大小的黑色視窗。
- **每個 npm 位置只建立一次**：`installations.json` 中這個 npm 位置還沒有 `shortcutsOffered` 標記時才建立，成功後才加上標記。在本功能以前安裝的學生沒有標記，所以下一次更新會建立一次捷徑。每次 `vanspod start` 重新登記時保留這個標記。更新（一鍵更新或 `npm install -g vanspod@<版本>`）時只更新還存在的捷徑，例如 node 路徑改變；學生已刪除的捷徑不再建立。
- **只動自己建立的捷徑**：目標的檔名是 `node.exe`，而且參數指向一個已登記 npm 安裝的 `bin\vanspod.cjs`，才是 VansPod 的捷徑。不比對 node 的完整路徑，因為每次 `vanspod start` 都以當時的 node 重新登記，換過 Node 版本後登記的路徑會和捷徑不同。同名但不是 VansPod npm 版建立的捷徑（例如學生為 exe 建立的捷徑）跳過，不覆寫。
- **多個 npm 安裝**：所有入口共用同一個背景服務，所以只有一組捷徑，指向最後安裝的那一個。
- **失敗不影響安裝**：捷徑建立失敗（例如 PowerShell 被封鎖）只顯示一行警告，npm 安裝仍然成功。這和安裝登記失敗分開處理；學生仍可用 `vanspod` 指令啟動。
- **完整移除刪除捷徑**：`vanspod uninstall` 與頁面「移除 VansPod」刪除目標屬於已登記 npm 安裝的捷徑。直接執行 `npm uninstall -g vanspod` 會留下捷徑；npm v7 起不執行 uninstall 腳本，這與 ADR-0008 的既有限制相同。

## Considered Options

- **第一次執行 `vanspod start` 時建立。** 否決：學生要先開終端機一次，與「安裝完就能雙擊」的目的不符。
- **新增 `vanspod shortcut` 指令，由學生自己執行。** 否決：學生不會知道要執行它。
- **目標設為 `vanspod.cmd`。** 否決：會出現一般大小的黑色視窗，圖示也要另外設定。
- **每次安裝或更新都重新建立捷徑。** 否決：學生刪掉的捷徑每次更新都會回來。
- **exe 版也自動建立。** 否決：exe 本身就是學生可以看到、可以移動的檔案；移動 exe 後自動建立的捷徑會失效。

## Consequences

- 啟動失敗時，錯誤訊息只在最小化的主控台中，學生看不到。exe 版現在也有相同的問題。
- npm v7 起，成功的安裝腳本不顯示輸出，所以捷徑失敗的警告通常看不到。學生沒看到捷徑時，仍可用 `vanspod` 指令開啟。
- 完整移除時若無法讀取捷徑（例如 PowerShell 被封鎖），捷徑會留下，移除仍會完成。
- 移除工具只拒絕真正的連結（symlink、junction）。OneDrive 重新導向的桌面上，雲端檔案也帶有 reparse point，但它們不是連結。
- 學生用 `npm install -g --ignore-scripts` 安裝時，不會有捷徑，也不會有安裝登記。
- 只用 `npm uninstall -g` 移除時，捷徑會指向不存在的程式。
