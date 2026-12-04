# Local Tool 可以使用整台電腦的檔案

**狀態：已實作（Jira VC-44，VC-48–VC-52）。** 日期：2026-12-04。修改 ADR 0013 的「範圍」與 ADR 0014 的「Auto Approval Exception」。詞彙見 `GLOSSARY.md`。

## Context

ADR 0013 讓 `list_files`、`read_file`、`write_file` 只能使用 Project Folder 裡的檔案，但 `bash` 從一開始就能讀寫整台電腦。所以這條界線沒有保護作用。它只讓 Agent 改用 `bash` 讀寫檔案。`bash` 的輸出格式不固定，也沒有 Secret File 的檢查。Auto Approval（ADR 0014）打開後，`bash` 不需要學生確認，Agent 更沒有理由使用專用工具。課堂電腦有還原機制，寫錯或刪錯的檔案可以恢復。

## 決定

- **範圍。** `list_files`、`read_file`、`write_file` 可以使用這台電腦上任何位置的檔案。所有學生都是這樣，沒有另外的開關。還是要先選 Project Folder。Project Folder 是起點：相對路徑從它開始算，`bash` 也從它開始執行。
- **路徑寫法。** 三個工具接受 `C:\...`、`C:/...`、Git Bash 的 `/c/...`，以及 `~/...`。
- **確認。** 讀取 Project Folder 裡的檔案，不需要確認。讀取 Project Folder 以外的位置（`list_files`、`read_file`），要經過 Local Tool Approval。VansPod 先問學生，然後才查看這個位置，所以被拒絕的讀取不會透露那裡有沒有檔案。Auto Approval 期間，VansPod 代替學生允許它。
- **Auto Approval Exception 不變。** 只有碰到 Secret File，以及 `bash` 刪除 Project Folder 以外的檔案，才在 Auto Approval 期間要學生確認。`write_file` 寫到 Project Folder 以外的位置，以及 `bash` 讀取 Project Folder 以外的位置，都不是例外。
- **Secret File 擴大。** Secret File 可以是單一檔案，也可以是整個算機密的資料夾裡的任何檔案。新增的位置有：
  - `~/.ssh/`
  - GitHub CLI 的設定資料夾
  - 瀏覽器的使用者資料夾
  - VansPod 自己的資料夾
  - `.git-credentials`

  `list_files` 不列出整個算機密的資料夾。一般資料夾裡的 Secret File 照常列出檔名，但 `read_file` 不讀它。
- **讓學生看到。** Approval Popup 與 Remote Agent Log 在 Project Folder 以外的位置上，標出「專案資料夾外」。Auto Approval 打開前的提醒加一句：Agent 可以不問學生就讀取這台電腦上的檔案（Secret File 除外），並把內容送到遠端。
- **vans-mcp-server。** 三個工具的說明改成可以使用整台電腦。`bash` 的說明請 Agent 讀檔時使用 `read_file`，列資料夾時使用 `list_files`。

## Considered Options

- **維持 Project Folder 的界線**：不採用。`bash` 已經沒有界線，所以這條界線只讓 Agent 改用比較難檢查的工具。
- **加一個開關，由學生打開後才放開範圍**：不採用。老師要所有學生預設就能用。
- **讀取 Project Folder 以外的位置也不用確認**：不採用。這比現在更寬：在一般模式下，`bash` 讀取 Project Folder 以外的位置也要學生確認。
- **新增例外：`write_file` 覆寫 Project Folder 以外已經存在的檔案**：不採用。課堂電腦有還原機制，寫入的傷害可以恢復。
- **只能讀取整台電腦，寫入只能在 Project Folder**（像 Codex 的 `workspace-write`）：不採用。讀取的風險比寫入大，而且 `bash` 的寫入也限制不住。
- **沙盒：讓 `bash` 用權限受限的帳號或 AppContainer 執行**：現在不做。只有它是真的隔離，但工程量大，而且學生需要的 Python、uv、Git 可能不能用。

## Consequences

- 還原機制只救得回寫入的傷害，救不回讀取的傷害。被讀走並送到遠端的資料收不回來，被偷的 token 在撤銷前也仍然有效。所以對讀取的保護，只剩下 Secret File 的檢查和 Auto Approval 前的提醒。
- VansPod 分辨不出一台電腦有沒有還原機制。學生自己的電腦也使用同樣的規則，學生要自己承擔寫入的風險。
- Secret File 的檢查用文字比對，只擋得住明顯的情況。這點和 ADR 0014 相同。
