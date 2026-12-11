# Environment Install 取代獨立的課前安裝助手

**狀態：已接受；「唯一入口」部分被 ADR-0018 取代（2026-12-10）。** 日期：2026-10-20。

## Context

學生的開發工具原本有兩套安裝程式：VansPod 的 Environment Install（uv、Git、Node.js、PowerShell 7），以及獨立的「凡思課前安裝助手」（`mz038197/vans-classroom-installer`，PowerShell 5.1 + WPF）。課前安裝助手多了 VS Code、嚴格的就緒驗證與官方安裝檔的簽章檢查，但兩套各自維護，對「已安裝」的判定也不一致。VansPod exe 內含 Node runtime，裸機即可執行（ADR-0008），所以課前安裝助手沒有非存在不可的理由。

## 決定

- ~~**Environment Install 是學生準備開發工具的唯一入口。**~~（被 ADR-0018 取代：VansPod 之外另有 Host Setup，任何人都能用。）把課前安裝助手的能力移植進 VansPod（TypeScript）：VS Code、Environment Tool Readiness（含「需要修復」）、一個工具失敗不影響其他工具、安裝後以驗證判定成功、安裝紀錄。移植完成後封存 `vans-classroom-installer`，不再發佈學生 zip。
- **winget 優先，沒有 winget 才從官方網站直接下載。** Git、Node.js、PowerShell 7 平時用 winget；偵測不到 winget 時改下載官方安裝檔。VS Code 一律用官方 User 安裝檔，uv 一律用官方 install script，兩者都不需要 winget。
- **直接下載的安裝檔一律驗證簽章後才執行。** Authenticode 必須有效，且簽署者是該工具預期的發行者；不符就不執行。下載有進度、最多重試三次；安裝檔留在下載快取，工具驗證通過才刪除，中止時立即刪除。

## Considered Options

- **兩套並存，課前用 bat、上課用 VansPod。**（ADR-0018 改為接受一個範圍較小的版本：Host Setup。）否決：同一個概念維護兩份實作，判定標準會繼續分歧。
- **VansPod 呼叫課前安裝助手的 PowerShell 腳本。** 否決：WPF 與瀏覽器頁面兩套介面，進度與 Abort Install 要跨語言溝通，一個產品維護兩種語言。
- **全部改成直接下載，不用 winget。** 否決：Git 與 PowerShell 的最新版本要查 GitHub API，未驗證的請求每個 IP 每小時 60 次；教室學生共用對外 IP，全班同時安裝會一起失敗。winget 沒有這個限制。

## Consequences

- Abort Install 沿用 ADR-0008，不採用課前安裝助手「不終止官方安裝程式」的做法；差別只在直接下載階段可以乾淨取消（見 ADR-0008 的補充）。
- 沒有 winget 的電腦仍可能在下載備援時碰到 GitHub 次數上限，畫面須如實顯示為失敗並可重試。

## 補充：GitHub CLI（VC-57，2026-12-05）

GitHub CLI（`gh`）照本決定加入，和 Git、Node.js、PowerShell 7 一樣：

- 平時用 winget（`GitHub.cli`）。沒有 winget 時，從 `cli/cli` 最新 release 下載 MSI，簽署者必須是 GitHub, Inc.，再用 msiexec 靜默安裝。MSI 自己會把安裝資料夾加進系統 PATH，不需要額外參數。
- Environment Tool Readiness 只檢查 `gh --version`。GitHub 登入是學生自己的身分，不算在就緒裡。
- 簽署者名稱含逗號，Windows 會把它加上引號（`O="GitHub, Inc."`），簽章比對依此處理。

## 補充：Host Setup 部分取代本決定（ADR-0018，2026-12-10）

被取代的部分：
- 「Environment Install 是學生準備開發工具的唯一入口」不再成立。任何人（老師或學生）都能在使用 VansPod 之前，用獨立的 Host Setup（`installer/vanspod-host-setup.cmd`）準備 winget、Environment Install 的全部工具（VS Code、uv、Git、Node.js、PowerShell 7、GitHub CLI）與 npm 版 VansPod。
- Considered Options 的「兩套並存」改為接受一個範圍較小的版本。本文件寫的分歧風險仍然存在，ADR-0018 的 Consequences 說明怎麼控制。

仍然有效的部分：
- Environment Install 仍在 VansPod 內，工具清單、winget 優先、簽章驗證與 Abort Install 都不變。~~Environment Install 不自動安裝 winget。~~（VC-125 推翻，見下一段。）

同時修改的部分：
- Environment Tool Readiness 對 Node.js 多一條：版本必須達到 VansPod `engines` 的最低版本（目前是 24）。Host Setup 用同一套判定，兩邊共用一份測試案例。
- `vans-classroom-installer` 仍然封存。Host Setup 是新的程式，不是恢復舊的課前安裝助手。

## 補充：Environment Install 先自動安裝 winget（VC-125，2026-12-11）

「winget 優先，沒有 winget 才從官方網站直接下載」改為：沒有 winget 時，Environment Install 先自動安裝 winget；安裝失敗，才沿用本決定的官方下載備援。細節見 ADR-0018 的同名補充。

- 官方下載備援仍然有效，也仍須驗證簽章。它是 winget 安裝失敗（或 Windows 太舊）時的備援。
- 本文件 Consequences 的「沒有 winget 的電腦仍可能碰到 GitHub 次數上限」只在 winget 安裝失敗時發生。
