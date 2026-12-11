# 任何人都能用 Host Setup 在使用 VansPod 前準備電腦

**狀態：已接受。** 日期：2026-12-10。部分取代 ADR-0011：「Environment Install 是準備開發工具的唯一入口」不再成立。

## Context

老師或學生的電腦可能沒有 Node.js，也沒有 winget。npm 版 VansPod 需要 Node.js 24 以上。VansPod 的 Environment Install 要先有 VansPod 才能用，而且它不安裝 winget，也不安裝 npm 版 VansPod。ADR-0011 否決了「課前用 bat、上課用 VansPod」，理由是兩套實作的判定標準會分歧。我們接受這個風險，換取一個不需要先有 VansPod、任何人點兩下就能用的準備程式，並用同一套判定規則與共用的測試案例控制分歧。

## 決定

- **任何人都能用 Host Setup。** 它是 VansPod 之外的一個獨立程式，不放進 VansPod，不分老師或學生。Environment Install 仍在 VansPod 內，兩者是兩個入口，不互相取代。
- **單一 `.cmd` 檔，主程式是 Windows 內建的 PowerShell 5.1 加 WPF。** 檔案為 `installer/vanspod-host-setup.cmd`，PowerShell 程式碼嵌在其中。`.cmd` 讀取自己的內容，再以 `-ExecutionPolicy Bypass` 執行。`release.yml` 把它和 `VansPod.exe` 一起附在 GitHub Release。檔名只用 ASCII。
- **兩個程序：裝給整台電腦的工具在提權的安裝程序中安裝，裝給使用者的工具在主畫面安裝。**
  - 主畫面以登入的使用者身分執行。偵測與 winget 安裝都在這裡做。
  - 提權的安裝程序安裝這些工具，它們都裝給整台電腦，需要系統管理員權限：
    - Git（winget `Git.Git`，或官方安裝檔）
    - Node.js（winget `OpenJS.NodeJS.LTS`，或官方 MSI）
    - PowerShell 7（winget `Microsoft.PowerShell`，或官方 MSI）
    - GitHub CLI（winget `GitHub.cli`，或官方 MSI）
  - 主畫面安裝這些工具，它們都裝給登入的使用者，不需要系統管理員權限：
    - VS Code：官方 User 安裝檔，裝在使用者的 `%LOCALAPPDATA%`。
    - uv：官方 install script，裝在使用者的 `%USERPROFILE%.localin`。
    - VansPod（npm）
  - 這些工具一定要在主畫面安裝。如果在提權程序中安裝，UAC 輸入另一個管理員帳號時，它們會裝給那個帳號。
  - 使用者按「安裝」，而且勾了任何一個裝給整台電腦的工具時，主畫面才啟動提權的安裝程序。整次執行只跳出一次 UAC。
  - 安裝程序的程式碼以 `-EncodedCommand` 傳入，要安裝的工具以參數傳入，只接受固定的工具名稱。這樣不讓不提權的程序換掉提權後執行的內容。
  - 安裝程序把進度寫進主畫面指定的狀態檔，主畫面讀取後更新畫面。主畫面以參數傳入狀態檔路徑，因為兩個程序可能是不同帳號，`%TEMP%` 也不同。
  - 使用者拒絕 UAC 時，勾選的整台電腦工具都記為失敗，原因是「未取得系統管理員權限」。VS Code 與 uv 照常安裝。如果 Node.js 已就緒，npm 版 VansPod 也照常安裝。
  - 主畫面以參數傳入自己的程序 ID。提權程序在每個項目開始前檢查主畫面是否還在。主畫面已關閉時，提權程序做完目前的項目，不開始後面的項目，在紀錄寫出沒有安裝的工具，然後結束。
- **先準備 winget，再安裝整台電腦的工具。準備 winget 在主畫面的程序中進行。**
  - UAC 先出現，主畫面再準備 winget。原因：使用者按「安裝」後還在電腦前，準備 winget 可能要好幾分鐘。
  - 提權程序啟動後先等待。主畫面準備完成後，把結果寫進一個檔案：可以使用 winget，或不能使用與原因。提權程序讀到結果後才開始安裝。
  - 提權程序最多等 25 分鐘。時間到時，它在紀錄寫出原因，不使用 winget，改從官方網站下載。主畫面在等待時關閉，提權程序就不安裝任何工具，然後結束。
  - 在 Windows 10 1809（build 17763）以上，從 `github.com/microsoft/winget-cli/releases/latest/download/` 下載 App Installer 與相依套件，驗證 Microsoft 簽章後執行 `Add-AppxPackage`。這個步驟不需要系統管理員權限，而且 winget 會裝給登入的使用者。這個網址不經過 GitHub API，不受每小時 60 次的上限。如果 Windows 版本太舊、winget 安裝失敗，或提權的帳號找不到 winget（例如 UAC 輸入的是另一個管理員帳號），就改從官方網站下載各工具，做法與 ADR-0011 的備援相同：驗證 Authenticode 簽章與預期發行者，不符就不執行。兩個程序一開始都啟用 TLS 1.2。
- **工具清單與 Environment Install 相同，再加上 VansPod（npm）。** 清單為：Git、Node.js、PowerShell 7、GitHub CLI、VS Code、uv、VansPod（npm）。每個工具的安裝方式（winget ID、官方安裝檔、簽署者、uv 的官方 install script）與 Environment Install 相同。
- **安裝順序。**
  1. 提權的安裝程序，依序為：Git、Node.js、PowerShell 7、GitHub CLI。UAC 在按下「安裝」後立刻出現，這時使用者還在電腦前。提權程序在主畫面準備好 winget 以後才開始安裝。
  2. 提權程序結束以後，主畫面從登錄檔重新讀取 PATH。
  3. 主畫面依序安裝：VS Code、uv、VansPod（npm）。VansPod 放在最後，因為它依賴 Node.js。
  - 兩段不同時進行，以避免兩個安裝程式互相干擾，畫面也比較清楚。
- **VansPod（npm）依賴 Node.js。**
  - 只有 Node.js 已就緒，或這次也勾選了 Node.js 時，才能勾選 VansPod。取消勾選 Node.js 而且它未就緒時，VansPod 也自動取消勾選，並且不能勾選。
  - VansPod 最後安裝，在提權的安裝程序結束以後才開始。這次 Node.js 失敗時，VansPod 不安裝，記為失敗，原因是「依賴的 Node.js 安裝失敗」。其他項目照常繼續安裝。
  - 在主畫面的程序（登入的使用者）執行 `npm install -g vanspod`。所以 npm 全域資料夾、安裝登記與 ADR-0017 的捷徑，都在登入的使用者的 `%APPDATA%` 與桌面。執行前，主畫面從登錄檔重新讀取系統與使用者的 PATH，因為 Node.js 是在主畫面啟動以後才裝的。
  - 如果 `npm prefix -g` 不在登入的使用者的 PATH 中，就把它加進使用者 PATH。原因：Node.js 安裝程式把這一項加到執行安裝的帳號，提權時用的可能是另一個帳號。
  - 狀態判定：用 `npm ls -g vanspod` 檢查。找得到就是已就緒，並顯示版本；找不到就是未安裝。安裝後用 `vanspod --version` 驗證，通過才算成功。已就緒時不更新，換版由 VansPod 自己的版本更新（ADR-0010）處理。
- **Host Setup 與 Environment Install 用同一套 Environment Tool Readiness。** 三種狀態：已就緒、需要修復、未安裝。Node.js 必須是 LTS、npm 可以執行，而且版本達到 VansPod `engines` 的最低版本（目前是 24）。「24 以上」這一條也加進 VansPod 的 Environment Install，所以兩邊的判定相同。例如 Node 22 LTS 在兩邊都是「需要修復」。
- **兩邊共用同一份就緒測試案例。** 判定案例寫成一個 JSON 檔，例如「`v22.11.0` 加上 npm 正常 → 需要修復」。VansPod 的 TypeScript 測試與 Host Setup 的引擎測試都讀這個檔，兩者都在 `npm test` 中執行。只改一邊的規則時，另一邊的測試會失敗。
- **勾選清單列出全部七個項目。** 已就緒的顯示版本，打勾但不能改。未安裝與需要修復的項目預設打勾，需要修復的顯示原因。全部已就緒時，直接顯示「全部已就緒」。
- **修復等於安裝最新 LTS 或最新版，不移除使用者原有的東西。** 安裝後重新驗證。如果 PATH 上第一個找到的仍是舊版（例如 nvm-windows 在前面），就記為失敗並寫出原因。
- **依序安裝，一個項目失敗不影響後面的項目。** 每個項目最多 20 分鐘，時間到就結束它的程序樹，記為失敗。畫面也提供「略過這一項」，結果同樣記為失敗，原因不同。只有安裝後驗證通過才算成功，結束碼為 0 不夠。
- **支援 Windows 10 與 11 的 x64 與 ARM64。**
- **紀錄寫在主畫面使用者的 `%TEMP%\VansPod-HostSetup-<日期時間>.log`**，提權程序的輸出也寫進同一個檔案。紀錄不放在 `%LOCALAPPDATA%\VansPod`，因為 ADR-0008 的完整移除會刪除它，而且 Host Setup 不屬於 VansPod。結果頁有「開啟紀錄」按鈕。
- **畫面以深色主題為主**，嵌入 VansPod logo，強調色用品牌顏色，字型用微軟正黑體。不跟著 Windows 的淺色設定切換。每個項目一張卡片：圖示、名稱、狀態標籤、版本。結果頁提醒使用者重新開啟終端機。

## Considered Options

- **只用 `VansPod.exe` 的 Environment Install。** 否決：要先有 VansPod；不能準備 winget，也不能準備 npm 版 VansPod 所需的 Node.js。
- **Host Setup 只給老師。** 否決（2026-12-10 修改）：學生也有相同的需要，例如想用 npm 版，或在上課前先在家準備。
- **主控台 TUI 勾選清單。** 否決：Windows 10 的 conhost 中，中文與顏色容易出錯。
- **每個工具各自跳出 UAC。** 否決：三次以上的 UAC，使用者容易漏按。
- **`.cmd` 啟動時整個提權，在提權程序中執行 `npm install -g`。** 否決：UAC 輸入另一個管理員帳號時，VansPod、捷徑與 PATH 都會裝給那個帳號。
- **整個程序提權，再借用登入使用者的身分執行 npm**（排程工作、複製 `explorer.exe` 的 token）。否決：需要 Win32 API 或排程工作，比較脆弱，也比較難除錯。兩個程序的做法只用 `Start-Process -Verb RunAs`。
- **winget 失敗就停止。** 否決：與「一個失敗不擋住後面」的需求不一致。
- **只裝 Git、Node.js、PowerShell 7，其他工具交給 Environment Install。** 否決（2026-12-10 修改）：使用者跑完 Host Setup 以後，還要再開 VansPod 安裝其他工具。我們接受兩邊的工具清單完全重疊，用同一套判定與共用測試案例控制分歧。

## Consequences

- 就緒規則有兩份實作：VansPod 的 TypeScript 與 Host Setup 的 PowerShell。共用的測試案例讓兩份實作不分開演變。兩邊的工具清單完全重疊，所以在 Environment Install 加入或移除一個工具時，也要在 Host Setup 做相同的變更。
- 同一台電腦可能先用 Host Setup，再用 Environment Install。兩者對每個工具的判定相同。
- VansPod 的 Environment Install 也要求 Node 24 以上。已有 Node 22 LTS 的學生，會在 VansPod 看到「需要修復」。
- **課堂建議：** 上課時只教 `VansPod.exe` 加上 Environment Install。exe 不需要 Node，裸機就能開，課堂上只教一條路。Host Setup 用在這三種情況：上課前在家準備、想用 npm 版、或電腦沒有 winget。學校電腦的學生通常沒有系統管理員權限，Host Setup 的 UAC 可能過不了。
- ~~**winget 的安裝只放在 Host Setup。**~~（VC-125 推翻，2026-12-11：見文末「補充」。）
- 主畫面與提權程序之間只透過檔案溝通：狀態檔、「略過這一項」的檔案、winget 準備結果的檔案。提權程序也檢查主畫面的程序是否還在。「略過這一項」與逾時由提權程序結束自己的子程序樹，主畫面不直接結束提權的程序。
- 用另一個管理員帳號提權時，winget 只裝在登入的使用者的帳號，提權程序看不到，所以系統工具一定走官方下載。這是預期的行為。
- 已開著的終端機看不到新的 PATH。結果頁要提醒使用者重新開啟終端機。
- 驗證方式：
  - 七個項目的版本判斷、就緒規則、VansPod 依賴規則與安裝流程，由 `node --test` 啟動 `powershell.exe` 執行 Host Setup 的引擎並注入假系統來測試，結果以 JSON 回傳。不用 Pester：Windows 內建 Pester 3.4，GitHub Actions 是 Pester 5，兩者語法不相容。
  - 完整流程在 Windows Sandbox（沒有 winget）中測試，Windows 10 與 11 各跑一次。另外跑一次「UAC 輸入另一個管理員帳號」的情況，確認 VS Code、uv、VansPod 與捷徑都裝在登入的帳號。
  - 結果寫在 `docs/verification/host-setup.md`。

## 補充：Environment Install 也先安裝 winget（VC-125，2026-12-11）

VC-125 推翻 VC-116 的 D5（「winget 的安裝只放在 Host Setup」）。VansPod 的 Environment Install 和 Host Setup 一樣，沒有 winget 時先自動安裝 winget。

- 使用者按「安裝」後，只有勾選了 Git、Node.js、PowerShell 7 或 GitHub CLI，而且找不到 winget 時，才準備 winget。它在第一個這類工具之前執行一次。只勾 VS Code 或 uv 時不準備。
- 規則與 Host Setup 相同：Windows build 17763 以上；從 `github.com/microsoft/winget-cli/releases/latest/download/` 下載 App Installer 與相依套件；驗證 Microsoft 簽章；執行 `Add-AppxPackage`。這個步驟不需要系統管理員權限。
- Windows 版本太舊、下載失敗、簽章驗證失敗、`Add-AppxPackage` 失敗，或安裝後仍找不到 winget 時，這次 Environment Install 記下「沒有 winget」。之後的工具走 ADR-0011 的官方下載備援，不重試 winget。畫面與紀錄顯示原因，但不算任何工具失敗。
- 進度：準備 winget 在畫面上是獨立的一列，顯示下載百分比，再顯示安裝中。經由 winget 安裝的工具只顯示「安裝中」，不解析 winget 的輸出。官方下載備援維持「下載中」加百分比。
- Abort Install（ADR-0008）涵蓋準備 winget：下載階段乾淨取消並刪除檔案，`Add-AppxPackage` 階段結束它的程序樹。中止後不繼續安裝其他工具。
- 兩邊的 winget 判定規則（build 門檻、失敗後備援、Microsoft 簽署者）加進共用的測試案例 JSON。
- Host Setup 與 Environment Install 仍是兩個入口，兩者的 winget 準備是兩份實作（PowerShell 與 TypeScript），由共用測試案例控制分歧。
