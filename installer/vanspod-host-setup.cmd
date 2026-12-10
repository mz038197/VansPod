@echo off
setlocal DisableDelayedExpansion
set "HOSTSETUP_SELF=%~f0"
set "PSModulePath="
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "$f=$env:HOSTSETUP_SELF; $t=[IO.File]::ReadAllText($f,(New-Object Text.UTF8Encoding($false))); $m=[regex]::Match($t,'(?m)^#==POWERSHELL==\r?$'); if(-not $m.Success){exit 9}; & ([ScriptBlock]::Create($t.Substring($m.Index+$m.Length))) @args" %*
exit /b %ERRORLEVEL%
#==POWERSHELL==
# Host Setup（畫面：VansPod 使用前準備），ADR-0018。
# 上面的批次檔部分只能用 ASCII，並且要用 CRLF；cmd 讀到 exit /b 就停止，不會讀這一段。
# 這一段由上面的 powershell.exe 以 UTF-8 讀出後執行（Windows PowerShell 5.1）。
#
# 結構：
#   $HostSetupEngine  引擎：就緒判定、勾選規則、安裝計畫與安裝流程。
#                     引擎只透過注入的 system 物件接觸外部，不碰 WPF，可以在背景 runspace 中執行。
#   $HostSetupSystem  真的 system 物件：執行指令、下載、簽章、紀錄檔等操作。
#   畫面              WPF 視窗，只呼叫引擎，並顯示引擎回報的事件。
# -Mode test 只載入引擎與 system 的定義，不開視窗（Seam B：src/test/hostSetup.test.ts）。
# -Mode view 再定義畫面的函式，也不開視窗（測試結果頁）。
param([string]$Mode = 'ui')

$HostSetupEngine = {
  # VansPod package.json 的 engines.node 最低主版本號。測試會比對兩邊的值。
  $HostSetupNodeMinimum = 24
  $HostSetupCheckTimeoutMs = 15000
  $HostSetupNodeLtsReason = '需要 Node.js LTS，且 npm 必須可正常執行'

  # 七個項目，依安裝順序排列（ADR-0018）。Scope：machine 由提權的安裝程序安裝，user 由主畫面安裝。
  # Pattern 與 src/windowsEnvironment.ts 的 VERSION_CHECK 相同；[regex]::IsMatch 區分大小寫，與 JS 相同。
  # Winget 是 winget 套件 ID（與 src/windowsEnvironment.ts 的 WINGET_IDS 相同）。
  # 沒有 winget 時的官方安裝檔（src/officialDownloads.ts）：Repo 是 GitHub 的 releases/latest，Assets 是各架構的檔名，
  # Signer 是簽章的 O=，Msi 是 MSI 的額外參數（沒有 Msi 的是 Inno Setup 的 .exe）。Node.js 的版本從 nodejs.org 查。
  $HostSetupTools = @(
    @{ Id = 'git'; Label = 'Git'; Command = 'git'; Pattern = '^git version \d+\.\d+'; Scope = 'machine'; Winget = 'Git.Git'
      Repo = 'git-for-windows/git'; Assets = @{ x64 = '^Git-\d[\d.]*-64-bit\.exe$'; arm64 = '^Git-\d[\d.]*-arm64\.exe$' }; Signer = 'Johannes Schindelin' }
    @{ Id = 'node'; Label = 'Node.js'; Command = 'node'; Pattern = '^v\d+\.\d+\.\d+$'; Scope = 'machine'; Winget = 'OpenJS.NodeJS.LTS'; Signer = 'OpenJS Foundation'; Msi = @() }
    @{ Id = 'pwsh'; Label = 'PowerShell 7'; Command = 'pwsh'; Pattern = '^PowerShell 7\.\d+\.\d+'; Scope = 'machine'; Winget = 'Microsoft.PowerShell'
      Repo = 'PowerShell/PowerShell'; Assets = @{ x64 = '^PowerShell-\d[\d.]*-win-x64\.msi$'; arm64 = '^PowerShell-\d[\d.]*-win-arm64\.msi$' }; Signer = 'Microsoft Corporation'; Msi = @('ADD_PATH=1') }
    @{ Id = 'gh'; Label = 'GitHub CLI'; Command = 'gh'; Pattern = '^gh version \d+\.\d+\.\d+'; Scope = 'machine'; Winget = 'GitHub.cli'
      Repo = 'cli/cli'; Assets = @{ x64 = '^gh_\d[\d.]*_windows_amd64\.msi$'; arm64 = '^gh_\d[\d.]*_windows_arm64\.msi$' }; Signer = 'GitHub, Inc.'; Msi = @() }
    @{ Id = 'vscode'; Label = 'VS Code'; Command = 'code'; Pattern = '^\d+\.\d+\.\d+(?:[-+]\S+)?(?:\r?\n|$)'; Scope = 'user' }
    @{ Id = 'uv'; Label = 'uv'; Command = 'uv'; Pattern = '^uv \d+\.\d+\.\d+'; Scope = 'user' }
    @{ Id = 'vanspod'; Label = 'VansPod（npm）'; Command = 'npm'; Pattern = 'vanspod@(\S+)'; Scope = 'user' }
  )

  function Get-HostSetupTool([string]$Tool) {
    $found = $HostSetupTools | Where-Object { $_.Id -eq $Tool } | Select-Object -First 1
    if ($null -eq $found) { throw ('Invalid tool: {0}' -f $Tool) }
    $found
  }

  # 一次檢查：結束碼必須為 0，而且完整輸出符合格式。原因的文字與 src/windowsEnvironment.ts 相同。
  function Invoke-HostSetupCheck($System, [string]$Command, [string[]]$Arguments, [string]$Pattern) {
    $result = & $System.Run $Command $Arguments $HostSetupCheckTimeoutMs
    $shown = (@($Command) + @($Arguments)) -join ' '
    if ($result.NotFound) { return @{ Ok = $false; Readiness = 'missing'; Reason = ('找不到 {0}' -f $Command) } }
    if ($result.TimedOut) {
      return @{ Ok = $false; Readiness = 'needsRepair'; Reason = ('{0} 檢查超過 {1} 秒，建議修復此工具' -f $shown, ($HostSetupCheckTimeoutMs / 1000)) }
    }
    if ($null -eq $result.ExitCode -or $result.ExitCode -ne 0) {
      $code = if ($null -eq $result.ExitCode) { '未知' } else { $result.ExitCode }
      return @{ Ok = $false; Readiness = 'needsRepair'; Reason = ('{0} 失敗（結束碼 {1}）' -f $shown, $code) }
    }
    $output = ([string]$result.Output).Trim()
    if (-not [regex]::IsMatch($output, $Pattern)) { return @{ Ok = $false; Readiness = 'needsRepair'; Reason = ('{0} 的輸出不是版本號' -f $shown) } }
    @{ Ok = $true; Output = $output }
  }

  function New-HostSetupReadiness([string]$Readiness, $Version = $null, $Reason = $null) {
    [ordered]@{ readiness = $Readiness; version = $Version; reason = $Reason }
  }

  # Environment Tool Readiness：ready、needsRepair、missing。
  function Get-HostSetupReadiness($System, [string]$Tool) {
    $definition = Get-HostSetupTool $Tool
    if ($Tool -eq 'vanspod') { return Get-HostSetupVansPodReadiness $System }
    $check = Invoke-HostSetupCheck $System $definition.Command @('--version') $definition.Pattern
    if (-not $check.Ok) { return New-HostSetupReadiness $check.Readiness $null $check.Reason }
    $version = ($check.Output -split '\r?\n')[0]
    if ($Tool -eq 'node') {
      # 課程套件只保證 LTS；npm 壞掉等於 Node.js 不能用；VansPod 需要 engines.node 的最低版本。
      $lts = Invoke-HostSetupCheck $System 'node' @('-p', 'Boolean(process.release.lts)') '^true$'
      if (-not $lts.Ok) { return New-HostSetupReadiness 'needsRepair' $version $HostSetupNodeLtsReason }
      $npm = Invoke-HostSetupCheck $System 'npm' @('--version') '^\d+\.\d+\.\d+$'
      if (-not $npm.Ok) { return New-HostSetupReadiness 'needsRepair' $version ('{0}（{1}）' -f $HostSetupNodeLtsReason, $npm.Reason) }
      $major = [int]([regex]::Match($version, '^v(\d+)').Groups[1].Value)
      if ($major -lt $HostSetupNodeMinimum) {
        return New-HostSetupReadiness 'needsRepair' $version ('VansPod 需要 Node.js {0} 以上的 LTS（目前是 {1}）' -f $HostSetupNodeMinimum, $version)
      }
    }
    New-HostSetupReadiness 'ready' $version
  }

  # VansPod（npm）：npm ls -g vanspod 找得到就是已就緒，否則是未安裝（ADR-0018）。
  function Get-HostSetupVansPodReadiness($System) {
    $result = & $System.Run 'npm' @('ls', '-g', 'vanspod') $HostSetupCheckTimeoutMs
    if ($result.NotFound) { return New-HostSetupReadiness 'missing' $null '找不到 npm' }
    if ($result.TimedOut) {
      return New-HostSetupReadiness 'needsRepair' $null ('npm ls -g vanspod 檢查超過 {0} 秒，建議修復此工具' -f ($HostSetupCheckTimeoutMs / 1000))
    }
    $match = [regex]::Match([string]$result.Output, 'vanspod@(\S+)')
    if ($result.ExitCode -eq 0 -and $match.Success) { return New-HostSetupReadiness 'ready' $match.Groups[1].Value }
    New-HostSetupReadiness 'missing'
  }

  # 進度事件：引擎呼叫 & $Report @{ type = ...; tool = ... }，畫面依事件更新。
  #   detecting、detected（偵測）；安裝流程的事件見 Invoke-HostSetupInstall。
  function Send-HostSetupEvent($Report, $ProgressEvent) {
    if ($null -ne $Report) { & $Report $ProgressEvent }
  }

  # 依安裝順序偵測七個項目。回傳每個項目：tool、label、scope、readiness、version、reason。
  function Invoke-HostSetupDetection($System, $Report = $null) {
    foreach ($definition in $HostSetupTools) {
      Send-HostSetupEvent $Report ([ordered]@{ type = 'detecting'; tool = $definition.Id })
      $readiness = Get-HostSetupReadiness $System $definition.Id
      Send-HostSetupEvent $Report ([ordered]@{ type = 'detected'; tool = $definition.Id; readiness = $readiness.readiness; version = $readiness.version; reason = $readiness.reason })
      [ordered]@{
        tool = $definition.Id; label = $definition.Label; scope = $definition.Scope
        readiness = $readiness.readiness; version = $readiness.version; reason = $readiness.reason
      }
    }
  }

  # 勾選清單：每個項目多了 checked 與 enabled。這些函式不改輸入，回傳新的清單。
  # 規則（ADR-0018）：
  #   已就緒：打勾，不能改。未安裝與需要修復：預設打勾。
  #   VansPod（npm）依賴 Node.js：Node.js 未就緒而且沒打勾時，VansPod 取消勾選並且不能勾。
  function Copy-HostSetupChoice($Item, [bool]$Checked, [bool]$Enabled) {
    [ordered]@{
      tool = $Item.tool; label = $Item.label; scope = $Item.scope
      readiness = $Item.readiness; version = $Item.version; reason = $Item.reason
      checked = $Checked; enabled = $Enabled
    }
  }

  function Update-HostSetupDependency($Selection) {
    $node = $Selection | Where-Object { $_.tool -eq 'node' } | Select-Object -First 1
    $nodeUsable = ($null -ne $node) -and ($node.readiness -eq 'ready' -or $node.checked)
    foreach ($choice in $Selection) {
      if ($choice.tool -eq 'vanspod' -and $choice.readiness -ne 'ready') {
        if ($nodeUsable) { $choice.enabled = $true } else { $choice.checked = $false; $choice.enabled = $false }
      }
    }
    , @($Selection)
  }

  function New-HostSetupSelection($Items) {
    $selection = @(foreach ($item in @($Items)) { Copy-HostSetupChoice $item $true ($item.readiness -ne 'ready') })
    Update-HostSetupDependency $selection
  }

  # 使用者按了一個項目的勾選框。不能改的項目不變。
  function Set-HostSetupChoice($Selection, [string]$Tool, [bool]$Checked) {
    $next = @(foreach ($choice in @($Selection)) {
      $copy = Copy-HostSetupChoice $choice $choice.checked $choice.enabled
      if ($copy.tool -eq $Tool -and $copy.enabled) { $copy.checked = $Checked }
      $copy
    })
    Update-HostSetupDependency $next
  }

  # 要安裝的項目：打勾而且未就緒，依安裝順序。
  function Get-HostSetupChosenTools($Selection) {
    @(foreach ($choice in @($Selection)) { if ($choice.checked -and $choice.readiness -ne 'ready') { $choice.tool } })
  }

  function Test-HostSetupAllReady($Items) {
    @(@($Items) | Where-Object { $_.readiness -ne 'ready' }).Count -eq 0
  }

  # ---- 安裝（ADR-0018）----
  # 每個項目最多 20 分鐘（下載加上安裝）。時間到就結束程序樹，記為失敗。
  $HostSetupInstallTimeoutMs = 1200000
  $HostSetupDownloadAttempts = 3
  $HostSetupRetryDelayMs = 2000
  # 安裝程式的結束碼只是參考；驗證通過才算成功。這些結束碼不寫進失敗原因（與 Environment Install 相同）。
  $HostSetupAcceptedExitCodes = @(0, 3010, -1978335189, 2316632107)

  # 一次安裝的工作階段：紀錄檔、下載資料夾、「略過這一項」的要求（Tool 是目前的項目）。
  # 這個 hashtable 是同步的：畫面執行緒設定 Skip，背景 runspace 中的引擎讀取它。
  function New-HostSetupSession($System) {
    $name = 'VansPod-HostSetup-' + (& $System.Now).ToString('yyyyMMdd-HHmmss')
    $temp = [string](& $System.TempFolder)
    [hashtable]::Synchronized(@{ LogPath = (Join-Path $temp ($name + '.log')); DownloadFolder = (Join-Path $temp $name); Skip = $false })
  }

  # 畫面按「略過這一項」時呼叫。引擎在下一個項目開始時清除這個要求。
  function Request-HostSetupSkip($Session) { $Session.Skip = $true }

  function Write-HostSetupLog($System, $Session, [string[]]$Lines) {
    & $System.AppendText $Session.LogPath ((@($Lines) -join "`r`n") + "`r`n")
  }

  # 一個安裝項目的結果。outcome：succeeded、failed、ready（原本就已就緒）、notChosen（沒勾選）。
  # cause 只在 failed 時有值，讓畫面與測試分辨原因：
  #   timeout、skipped、download、signature、architecture、notStarted、verify、
  #   elevation（拒絕 UAC 或無法啟動提權程序）、elevated（提權程序沒有完成就結束）、dependency（這次 Node.js 安裝失敗）。
  function New-HostSetupResult($Definition, [string]$Outcome, $Version = $null, $Reason = $null, $Cause = $null) {
    [ordered]@{ tool = $Definition.Id; label = $Definition.Label; outcome = $Outcome; version = $Version; reason = $Reason; cause = $Cause }
  }

  # result 事件：結果去掉 label。
  function Send-HostSetupResult($Report, $Result) {
    Send-HostSetupEvent $Report ([ordered]@{ type = 'result'; tool = $Result.tool; outcome = $Result.outcome; version = $Result.version; reason = $Result.reason; cause = $Result.cause })
  }

  function New-HostSetupFailure([string]$Cause, [string]$Reason) { @{ Failure = @{ Cause = $Cause; Reason = $Reason } } }

  # 一個項目的安裝內容：安裝函式之間一起傳遞。Deadline 是這個項目的期限（下載加安裝共 20 分鐘）。
  function New-HostSetupItemContext($System, $Session, $Definition, $Report) {
    @{ System = $System; Session = $Session; Definition = $Definition; Report = $Report; Deadline = (& $System.Now).AddMilliseconds($HostSetupInstallTimeoutMs) }
  }

  function Get-HostSetupRemainingMs($Item) {
    [int][Math]::Max(1, [Math]::Floor(($Item.Deadline - (& $Item.System.Now)).TotalMilliseconds))
  }

  # 逾時與略過都結束程序樹，記為失敗，原因不同。
  function Get-HostSetupStopFailure($Result) {
    if ($Result.Skipped) { return New-HostSetupFailure 'skipped' '已略過（使用者按了「略過這一項」）' }
    if ($Result.TimedOut) { return New-HostSetupFailure 'timeout' ('超過 {0} 分鐘仍未完成，已停止安裝' -f ($HostSetupInstallTimeoutMs / 60000)) }
    $null
  }

  # Windows 架構：與 src/windowsEnvironment.ts 的 windowsArchitecture() 相同。
  function Get-HostSetupArchitecture($System, [string]$Label) {
    $raw = ([string](& $System.Architecture)).ToUpperInvariant()
    if ($raw -eq 'AMD64') { return @{ Name = 'x64' } }
    if ($raw -eq 'ARM64') { return @{ Name = 'arm64' } }
    New-HostSetupFailure 'architecture' ('無法判斷 Windows 架構（{0}），{1} 只提供 x64 與 arm64 安裝檔' -f $raw, $Label)
  }

  # 簽署者比對：與 src/officialDownloads.ts 的 signedBy() 相同，O= 的值必須完全相同。
  function Test-HostSetupSigner([string]$Subject, [string]$Organization) {
    $value = $Organization
    if ($Organization -match '[,+"\\<>;=]') { $value = '"' + $Organization.Replace('"', '""') + '"' }
    [regex]::IsMatch($Subject, '(?:^|,\s*)O=' + [regex]::Escape($value) + '(?:,|$)')
  }

  # 下載：最多 3 次，只重試暫時性的錯誤（網路錯誤、HTTP 5xx、408、429），與 Environment Install 相同。
  # Download(Url, Destination, TimeoutMs, Control, OnProgress) -> @{ Ok; Status; Error; TimedOut; Skipped }
  function Invoke-HostSetupDownload($Item, [string]$Url, [string]$Destination) {
    $System = $Item.System
    $Session = $Item.Session
    $Report = $Item.Report
    $tool = $Item.Definition.Id
    $onProgress = { param($Received, $Total) Send-HostSetupEvent $Report ([ordered]@{ type = 'downloadProgress'; tool = $tool; received = $Received; total = $Total }) }
    $lastError = ''
    $tried = 0
    while ($tried -lt $HostSetupDownloadAttempts) {
      $tried++
      Send-HostSetupEvent $Report ([ordered]@{ type = 'downloading'; tool = $tool; attempt = $tried })
      $result = & $System.Download $Url $Destination (Get-HostSetupRemainingMs $Item) $Session $onProgress
      if ($result.Ok) {
        Write-HostSetupLog $System $Session @(('下載：{0}' -f $Url))
        return @{ Failure = $null }
      }
      $stop = Get-HostSetupStopFailure $result
      if ($null -ne $stop) { return $stop }
      $status = $result.Status
      if ($null -ne $status) { $lastError = '下載失敗（HTTP {0}）' -f $status } else { $lastError = [string]$result.Error }
      Write-HostSetupLog $System $Session @(('下載失敗（第 {0} 次）：{1}：{2}' -f $tried, $Url, $lastError))
      $temporary = ($null -eq $status) -or ([int]$status -ge 500) -or ([int]$status -eq 408) -or ([int]$status -eq 429)
      if (-not $temporary) { break }
      if ($tried -lt $HostSetupDownloadAttempts) { & $System.Sleep $HostSetupRetryDelayMs }
    }
    New-HostSetupFailure 'download' ('下載失敗：{0}（已嘗試 {1} 次）' -f $lastError, $tried)
  }

  # 執行安裝程式或安裝指令，輸出寫進紀錄（格式與 Environment Install 的紀錄相同）。
  function Invoke-HostSetupInstallCommand($Item, [string]$Command, [string[]]$Arguments, [string]$NotStarted) {
    Send-HostSetupEvent $Item.Report ([ordered]@{ type = 'installing'; tool = $Item.Definition.Id })
    $result = & $Item.System.Run $Command $Arguments (Get-HostSetupRemainingMs $Item) $Item.Session
    $code = if ($result.NotFound) { '無法啟動' } elseif ($result.Skipped -or $result.TimedOut) { '已中止' } else { [string]$result.ExitCode }
    Write-HostSetupLog $Item.System $Item.Session @(('指令：{0}' -f ((@($Command) + @($Arguments)) -join ' ')), ('結束碼：{0}' -f $code), '輸出：', ([string]$result.Output).TrimEnd())
    if ($result.NotFound) { return New-HostSetupFailure 'notStarted' $NotStarted }
    $stop = Get-HostSetupStopFailure $result
    if ($null -ne $stop) { return $stop }
    @{ Failure = $null; ExitCode = $result.ExitCode }
  }

  # VS Code：官方 User 安裝檔（src/officialDownloads.ts 的 vsCodeInstaller()），驗證 Microsoft 簽章後才執行。
  function Install-HostSetupVsCode($Item) {
    $architecture = Get-HostSetupArchitecture $Item.System $Item.Definition.Label
    if ($architecture.Failure) { return $architecture }
    $installer = Join-Path $Item.Session.DownloadFolder ('VSCodeUserSetup-{0}.exe' -f $architecture.Name)
    $url = 'https://update.code.visualstudio.com/latest/win32-{0}-user/stable' -f $architecture.Name
    $download = Invoke-HostSetupDownload $Item $url $installer
    if ($download.Failure) { return $download }
    $unsigned = Get-HostSetupSignatureFailure $Item.System $installer 'Microsoft Corporation'
    if ($unsigned) { return $unsigned }
    $setupLog = Join-Path $Item.Session.DownloadFolder ('VSCodeUserSetup-{0}.log' -f $architecture.Name)
    $arguments = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/MERGETASKS=desktopicon,addcontextmenufiles,addcontextmenufolders,addtopath,!runcode', ('/LOG=' + $setupLog))
    Invoke-HostSetupInstallCommand $Item $installer $arguments '安裝檔無法啟動'
  }

  # uv：官方 install script（src/windowsEnvironment.ts 的 uv 安裝指令）。
  # 與 Environment Install 刻意的差異：子程序的 powershell.exe 不會繼承這個程序的 TLS 設定，所以先啟用 TLS 1.2，舊的 Windows 10 才連得上。
  function Install-HostSetupUv($Item) {
    $script = '[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12; irm https://astral.sh/uv/install.ps1 | iex'
    Invoke-HostSetupInstallCommand $Item 'powershell.exe' @('-ExecutionPolicy', 'ByPass', '-c', $script) '安裝命令無法啟動。'
  }

  # Git、Node.js、PowerShell 7、GitHub CLI：在提權的安裝程序中用 winget 安裝給整台電腦。
  # 參數與 src/windowsEnvironment.ts 的 winget 指令相同；修復時也是安裝最新 LTS 或最新版，不移除舊版。
  function Install-HostSetupWinget($Item) {
    $arguments = @('install', '--id', $Item.Definition.Winget, '-e', '--source', 'winget', '--disable-interactivity', '-h', '--accept-package-agreements', '--accept-source-agreements')
    Invoke-HostSetupInstallCommand $Item 'winget' $arguments '安裝命令無法啟動。'
  }

  # 官方安裝檔的網址與檔名（src/officialDownloads.ts 的 lookupDownload()）。查詢失敗時回傳失敗，原因的文字與 VansPod 相近。
  function Find-HostSetupOfficialInstaller($System, $Definition, [string]$Architecture) {
    $label = $Definition.Label
    $url = if ($Definition.Repo) { 'https://api.github.com/repos/{0}/releases/latest' -f $Definition.Repo } else { 'https://nodejs.org/dist/index.json' }
    $reply = & $System.FetchJson $url
    if (-not $reply.Ok) {
      $status = $reply.Status
      if ($null -eq $status) { $why = '：{0}' -f $reply.Error }
      elseif ($Definition.Repo -and ([int]$status -eq 403 -or [int]$status -eq 429)) { $why = '：GitHub 查詢次數已達上限（同一個網路每小時 60 次）' }
      else { $why = '（HTTP {0}）' -f $status }
      return New-HostSetupFailure 'download' ('查詢 {0} 最新版本失敗{1}，請稍後再試' -f $label, $why)
    }
    if ($Definition.Repo) {
      $pattern = $Definition.Assets[$Architecture]
      $found = @($reply.Value.assets) | Where-Object { [regex]::IsMatch([string]$_.name, $pattern) -and $_.browser_download_url -is [string] } | Select-Object -First 1
      if ($found) { return @{ Url = $found.browser_download_url; Name = [string]$found.name } }
    } else {
      # index.json 由新到舊排列；第一個 LTS 就是最新的 LTS。
      $found = @($reply.Value) | Where-Object { $_.lts -and [regex]::IsMatch([string]$_.version, '^v\d+\.\d+\.\d+$') } | Select-Object -First 1
      if ($found) {
        $name = 'node-{0}-{1}.msi' -f $found.version, $Architecture
        return @{ Url = ('https://nodejs.org/dist/{0}/{1}' -f $found.version, $name); Name = $name }
      }
    }
    New-HostSetupFailure 'download' ('找不到 {0} 的 {1} 安裝檔，請稍後再試' -f $label, $Architecture)
  }

  # 沒有 winget 時：依 CPU 架構下載官方安裝檔，驗證簽章與發行者，再以靜默模式執行（與 Environment Install 的備援相同）。
  function Install-HostSetupOfficial($Item) {
    $definition = $Item.Definition
    $architecture = Get-HostSetupArchitecture $Item.System $definition.Label
    if ($architecture.Failure) { return $architecture }
    $installer = Find-HostSetupOfficialInstaller $Item.System $definition $architecture.Name
    if ($installer.Failure) { return $installer }
    $path = Join-Path $Item.Session.DownloadFolder $installer.Name
    $download = Invoke-HostSetupDownload $Item $installer.Url $path
    if ($download.Failure) { return $download }
    $unsigned = Get-HostSetupSignatureFailure $Item.System $path $definition.Signer
    if ($unsigned) { return $unsigned }
    $setupLog = [IO.Path]::ChangeExtension($path, '.log')
    if ($null -eq $definition.Msi) {
      return Invoke-HostSetupInstallCommand $Item $path @('/VERYSILENT', '/NORESTART', '/NOCANCEL', '/SP-', '/SUPPRESSMSGBOXES', ('/LOG=' + $setupLog)) '安裝檔無法啟動'
    }
    $arguments = @('/i', $path, '/qn', '/norestart') + @($definition.Msi) + @('/L*v', $setupLog)
    Invoke-HostSetupInstallCommand $Item 'msiexec' $arguments '安裝檔無法啟動'
  }

  # 裝給整台電腦的工具：提權的帳號找得到 winget 就用 winget，否則改從官方網站下載。
  # 主畫面沒裝成 winget（Windows 太舊或安裝失敗），或 UAC 輸入了另一個管理員帳號時，這裡都找不到 winget。
  # 等不到主畫面準備 winget 時（Session.NoWinget），不使用 winget。
  function Install-HostSetupMachineTool($Item) {
    if ($Item.Session.NoWinget) {
      Write-HostSetupLog $Item.System $Item.Session @('不使用 winget，改從官方網站下載')
      return Install-HostSetupOfficial $Item
    }
    if (& $Item.System.FindCommand 'winget') { return Install-HostSetupWinget $Item }
    Write-HostSetupLog $Item.System $Item.Session @('找不到 winget，改從官方網站下載')
    Install-HostSetupOfficial $Item
  }

  # ---- winget（ADR-0018）----
  # 主畫面（不提權）在提權程序之前安裝 winget：從 winget-cli 的 releases/latest/download/ 下載（不經過 GitHub API），
  # 驗證 Microsoft 簽章，再以 Add-AppxPackage 安裝給登入的使用者。Windows build 17763 以上才安裝。
  $HostSetupWingetMinimumBuild = 17763
  $HostSetupWingetRelease = 'https://github.com/microsoft/winget-cli/releases/latest/download/'
  $HostSetupWingetBundle = 'Microsoft.DesktopAppInstaller_8wekyb3d8bbwe.msixbundle'

  # 檔案的簽章必須有效，而且 O= 是預期的發行者。不符時刪除檔案，回傳失敗（與 src/officialInstaller.ts 相同）。
  function Get-HostSetupSignatureFailure($System, [string]$Path, [string]$Organization) {
    $signature = & $System.Signature $Path
    if ([string]$signature.Status -eq 'Valid' -and (Test-HostSetupSigner ([string]$signature.Subject) $Organization)) { return $null }
    & $System.RemoveFile $Path
    $status = if ($signature.Status) { [string]$signature.Status } else { '未知' }
    $signer = if ($signature.Subject) { '，簽署者 ' + [string]$signature.Subject } else { '' }
    New-HostSetupFailure 'signature' ('安裝檔簽章驗證失敗（{0}{1}），為了安全不執行' -f $status, $signer)
  }

  function Install-HostSetupWingetPackage($System, $Session, $Report) {
    $architecture = Get-HostSetupArchitecture $System 'winget'
    if ($architecture.Failure) { return $architecture }
    $folder = Join-Path $Session.DownloadFolder 'winget'
    # 下載進度改成畫面上方的說明（winget 不是清單中的項目）。
    $hostSetupWingetReport = $Report
    $progress = {
      param($ProgressEvent)
      if ($ProgressEvent.type -eq 'downloadProgress' -and $ProgressEvent.total -gt 0) {
        Send-HostSetupEvent $hostSetupWingetReport ([ordered]@{ type = 'notice'; message = ('正在安裝 winget：下載 {0}%' -f [Math]::Floor(100 * $ProgressEvent.received / $ProgressEvent.total)) })
      }
    }
    $item = New-HostSetupItemContext $System $Session @{ Id = 'winget'; Label = 'winget' } $progress
    $zip = Join-Path $folder 'DesktopAppInstaller_Dependencies.zip'
    $bundle = Join-Path $folder $HostSetupWingetBundle
    foreach ($file in $zip, $bundle) {
      $download = Invoke-HostSetupDownload $item ($HostSetupWingetRelease + (Split-Path $file -Leaf)) $file
      if ($download.Failure) { return $download }
    }
    $files = @(& $System.ExpandArchive $zip (Join-Path $folder 'Dependencies'))
    $dependencies = @($files | Where-Object { $_ -like ('*\{0}\*.appx' -f $architecture.Name) })
    if ($dependencies.Count -eq 0) { return New-HostSetupFailure 'download' ('相依套件中沒有 {0} 的檔案' -f $architecture.Name) }
    foreach ($file in @($bundle) + $dependencies) {
      $unsigned = Get-HostSetupSignatureFailure $System $file 'Microsoft Corporation'
      if ($unsigned) { return $unsigned }
    }
    $added = & $System.AddAppx $bundle $dependencies
    if (-not $added.Ok) { return New-HostSetupFailure 'notStarted' ('Add-AppxPackage 失敗：{0}' -f $added.Error) }
    & $System.RefreshPath
    if (-not (& $System.FindCommand 'winget')) { return New-HostSetupFailure 'verify' '安裝後仍找不到 winget' }
    @{ Failure = $null }
  }

  # 需要裝給整台電腦的工具，而且找不到 winget 時才執行。失敗或 Windows 太舊時，提權程序改從官方網站下載。
  # 回傳 $null（可以使用 winget）或不能使用的原因。
  function Initialize-HostSetupWinget($System, $Session, $Report) {
    if (& $System.FindCommand 'winget') { return $null }
    Write-HostSetupLog $System $Session @('', '== winget ==')
    $build = [int](& $System.WindowsBuild)
    if ($build -lt $HostSetupWingetMinimumBuild) {
      $reason = 'Windows 版本太舊（build {0}），winget 需要 build {1} 以上' -f $build, $HostSetupWingetMinimumBuild
    } else {
      Send-HostSetupEvent $Report ([ordered]@{ type = 'notice'; message = '正在安裝 winget…' })
      $step = Install-HostSetupWingetPackage $System $Session $Report
      if (-not $step.Failure) {
        Write-HostSetupLog $System $Session @('結果：成功')
        return $null
      }
      $reason = 'winget 安裝失敗：{0}' -f $step.Failure.Reason
    }
    $message = '{0}。Git、Node.js、PowerShell 7、GitHub CLI 改從官方網站下載。' -f $reason
    Write-HostSetupLog $System $Session @(('結果：失敗：{0}' -f $message))
    Send-HostSetupEvent $Report ([ordered]@{ type = 'notice'; message = $message; keep = $true })
    $reason
  }

  # VansPod（npm）：在主畫面以登入的使用者身分執行 npm install -g vanspod，
  # npm 的全域資料夾、安裝登記與 ADR-0017 的捷徑才都在這個使用者底下（ADR-0018）。已就緒的不更新（ADR-0010）。
  function Install-HostSetupVansPod($Item) {
    $System = $Item.System
    $Session = $Item.Session
    & $System.RefreshPath
    $prefix = & $System.Run 'npm' @('prefix', '-g') (Get-HostSetupRemainingMs $Item) $Session
    if ($prefix.NotFound) { return New-HostSetupFailure 'notStarted' '找不到 npm' }
    $stop = Get-HostSetupStopFailure $prefix
    if ($null -ne $stop) { return $stop }
    # 輸出可能有 npm 的警告，取最後一個像資料夾的行。
    $folder = @(([string]$prefix.Output) -split '\r?\n' | ForEach-Object { $_.Trim() } | Where-Object { $_ -match '^(?:[A-Za-z]:\\|\\\\)' }) | Select-Object -Last 1
    if ($prefix.ExitCode -eq 0 -and $folder) { Add-HostSetupUserPath $System $Session $folder }
    Invoke-HostSetupInstallCommand $Item 'npm' @('install', '-g', 'vanspod') '安裝命令無法啟動。'
  }

  # npm prefix -g 不在使用者 PATH 中時加進去（例如 Node.js 由另一個管理員帳號安裝）。
  # 比對時展開 %VAR%，不分大小寫，不看結尾的 \（與 src/systemPath.ts 相同）。寫回時保留原本的 %VAR%。
  function Add-HostSetupUserPath($System, $Session, [string]$Folder) {
    $raw = [string](& $System.ReadUserPath)
    $key = { param($Entry) [Environment]::ExpandEnvironmentVariables($Entry).Trim().TrimEnd('\').ToLowerInvariant() }
    $wanted = & $key $Folder
    foreach ($entry in ($raw -split ';')) { if ($entry.Trim() -and (& $key $entry) -eq $wanted) { return } }
    $kept = $raw.TrimEnd(';')
    $next = if ($kept) { $kept + ';' + $Folder } else { $Folder }
    try { & $System.WriteUserPath $next } catch { Write-HostSetupLog $System $Session @(('無法把 {0} 加進使用者 PATH：{1}' -f $Folder, $_)); return }
    Write-HostSetupLog $System $Session @(('使用者 PATH 加入：{0}' -f $Folder))
    & $System.RefreshPath
  }

  # 安裝後用 vanspod --version 驗證（npm ls -g 只代表 npm 有登記）。
  function Get-HostSetupVansPodVersion($System) {
    $check = Invoke-HostSetupCheck $System 'vanspod' @('--version') '^\d+\.\d+\.\d+'
    if (-not $check.Ok) { return New-HostSetupReadiness $check.Readiness $null $check.Reason }
    New-HostSetupReadiness 'ready' ($check.Output -split '\r?\n')[0]
  }

  # 修復 Node.js 後，PATH 上第一個找到的 node 仍是舊版（例如 nvm-windows 的版本）。Host Setup 不移除舊版，寫出原因。
  function Get-HostSetupOldNodeFailure($System, $Readiness) {
    if (-not $Readiness.version) { return $null }
    $major = [regex]::Match([string]$Readiness.version, '^v(\d+)')
    if (-not $major.Success -or [int]$major.Groups[1].Value -ge $HostSetupNodeMinimum) { return $null }
    $found = & $System.FindCommand 'node'
    $where = if ($found) { '（{0}）' -f $found } else { '' }
    New-HostSetupFailure 'verify' ('PATH 上第一個找到的 Node.js 仍是舊版 {0}{1}。新版已安裝，但 Host Setup 不移除舊版；請調整 PATH 或切換 Node.js 版本，讓 {2} 以上的版本排在前面' -f $Readiness.version, $where, $HostSetupNodeMinimum)
  }

  # 安裝後重新驗證。結束碼不是成功的依據（失敗原因的文字與 src/classroomApp.ts 的 environmentInstallFailure() 相同）。
  function Get-HostSetupVerifyFailure($Readiness, $ExitCode) {
    $prefix = ''
    if ($null -ne $ExitCode -and $HostSetupAcceptedExitCodes -notcontains $ExitCode) { $prefix = '安裝失敗（結束碼 {0}），' -f $ExitCode }
    if ($Readiness.readiness -eq 'missing') { return New-HostSetupFailure 'verify' ($prefix + '安裝後仍偵測不到') }
    $detail = if ($Readiness.reason) { '：' + $Readiness.reason } else { '' }
    New-HostSetupFailure 'verify' ($prefix + '安裝後仍需要修復' + $detail)
  }

  # 一個項目：清除略過要求、安裝、驗證、送出 result 事件。
  function Invoke-HostSetupItem($System, $Session, [string]$Tool, $Report) {
    $definition = Get-HostSetupTool $Tool
    $Session.Skip = $false
    $Session.Tool = $Tool
    Send-HostSetupEvent $Report ([ordered]@{ type = 'start'; tool = $Tool })
    Write-HostSetupLog $System $Session @('', ('== {0} ==' -f $definition.Label))
    $item = New-HostSetupItemContext $System $Session $definition $Report
    $step = switch ($Tool) {
      'vscode' { Install-HostSetupVsCode $item }
      'uv' { Install-HostSetupUv $item }
      { $definition.Scope -eq 'machine' } { Install-HostSetupMachineTool $item }
      default { Install-HostSetupVansPod $item }
    }
    if (-not $step.Failure) {
      Send-HostSetupEvent $Report ([ordered]@{ type = 'verifying'; tool = $Tool })
      $readiness = if ($Tool -eq 'vanspod') { Get-HostSetupVansPodVersion $System } else { Get-HostSetupReadiness $System $Tool }
      if ($readiness.readiness -eq 'ready') {
        $result = New-HostSetupResult $definition 'succeeded' $readiness.version
      } else {
        $oldNode = $null
        if ($Tool -eq 'node' -and ($null -eq $step.ExitCode -or $HostSetupAcceptedExitCodes -contains $step.ExitCode)) { $oldNode = Get-HostSetupOldNodeFailure $System $readiness }
        if ($null -ne $oldNode) { $step = $oldNode } else { $step = Get-HostSetupVerifyFailure $readiness $step.ExitCode }
      }
    }
    if ($step.Failure) { $result = New-HostSetupResult $definition 'failed' $null $step.Failure.Reason $step.Failure.Cause }
    $verdict = if ($result.outcome -eq 'succeeded') { '成功：{0}' -f $result.version } else { '失敗：{0}' -f $result.reason }
    Write-HostSetupLog $System $Session @(('結果：{0}' -f $verdict))
    Send-HostSetupResult $Report $result
    $result
  }

  # 安裝計畫：勾選的項目依安裝順序分成兩段。elevated 由提權的安裝程序安裝，main 由主畫面安裝。
  # 只接受工具表中的名稱。
  function New-HostSetupInstallPlan([string[]]$Tools) {
    $chosen = @($Tools | Where-Object { $_ })
    foreach ($tool in $chosen) { [void](Get-HostSetupTool $tool) }
    [ordered]@{
      elevated = @($HostSetupTools | Where-Object { $_.Scope -eq 'machine' -and $chosen -contains $_.Id } | ForEach-Object { $_.Id })
      main = @($HostSetupTools | Where-Object { $_.Scope -eq 'user' -and $chosen -contains $_.Id } | ForEach-Object { $_.Id })
    }
  }

  # ---- 提權的安裝程序（ADR-0018）----
  # 主畫面以 & $System.StartElevated $Request 啟動它（整次執行只跳出一次 UAC）。$Request：
  #   Tools（只接受 git、node、pwsh、gh）、StatePath、SkipPath、WingetPath、LogPath、DownloadFolder（登入使用者的 %TEMP% 中）、
  #   MainProcessId（主畫面的程序 ID）。
  # UAC 在按下「安裝」後馬上出現；主畫面接著準備 winget，完成後把結果寫進 WingetPath（ready，或 unavailable: 原因）。
  # 提權程序先等這個檔案，再安裝。每個項目開始前檢查主畫面是否還在；主畫面關閉時不再開始後面的項目。
  # 提權程序把事件寫進狀態檔，一行一個 JSON：start、downloading、downloadProgress、installing、verifying、result，
  # 最後是 elevatedFinished，或發生錯誤時 elevatedFailed {message}。主畫面讀取後轉給畫面。
  # 「略過這一項」：主畫面把目前項目的名稱寫進 SkipPath；提權程序的 Run 與 Download 讀到相同名稱就結束程序樹。
  $HostSetupElevatedTools = @('git', 'node', 'pwsh', 'gh')
  $HostSetupElevatedPollMs = 250
  # 提權程序等主畫面準備 winget 的上限：winget 的下載與安裝最多 20 分鐘，再多 5 分鐘。
  $HostSetupElevatedWaitMs = 1500000

  function Assert-HostSetupElevatedTools([string[]]$Tools) {
    if (@($Tools).Count -eq 0) { throw 'Invalid tool: (none)' }
    foreach ($tool in @($Tools)) { if ($HostSetupElevatedTools -cnotcontains $tool) { throw ('Invalid tool: {0}' -f $tool) } }
  }

  # 狀態檔、略過要求與 winget 準備結果的檔案放在紀錄檔旁邊，檔名相同，副檔名不同。
  function New-HostSetupElevatedRequest($Session, [string[]]$Tools) {
    $base = $Session.LogPath -replace '\.log$', ''
    @{ Tools = @($Tools); StatePath = $base + '.state'; SkipPath = $base + '.skip'; WingetPath = $base + '.winget'; LogPath = $Session.LogPath; DownloadFolder = $Session.DownloadFolder; MainProcessId = $PID }
  }

  # 主畫面的程序 ID 必須是正整數。
  function Assert-HostSetupProcessId($Value) {
    if (-not ([string]$Value -match '^[1-9]\d{0,9}$')) { throw ('Invalid process id: {0}' -f $Value) }
  }

  # 等主畫面準備好 winget。回傳 $false 表示主畫面已關閉。等太久時記在紀錄檔，不使用 winget（改從官方網站下載）。
  function Wait-HostSetupWingetSignal($System, $Session, $Request) {
    for ($waited = 0; $waited -lt $HostSetupElevatedWaitMs; $waited += $HostSetupElevatedPollMs) {
      if ([string](& $System.ReadText $Request.WingetPath)) { return $true }
      if (-not (& $System.ProcessExists $Request.MainProcessId)) { return $false }
      & $System.Sleep $HostSetupElevatedPollMs
    }
    $Session.NoWinget = $true
    Write-HostSetupLog $System $Session @('', ('等候主畫面準備 winget 超過 {0} 分鐘，改從官方網站下載' -f ($HostSetupElevatedWaitMs / 60000)))
    $true
  }

  # 在提權程序中執行：依序安裝 Request.Tools，一個失敗，後面照常繼續。逾時與略過由 Invoke-HostSetupItem 處理。
  function Invoke-HostSetupElevatedInstall($System, $Request) {
    foreach ($name in 'StatePath', 'SkipPath', 'WingetPath', 'LogPath', 'DownloadFolder') {
      if (-not [IO.Path]::IsPathRooted([string]$Request.$name)) { throw ('Invalid path: {0}' -f $name) }
    }
    Assert-HostSetupProcessId $Request.MainProcessId
    $hostSetupElevatedSystem = $System
    $hostSetupStatePath = [string]$Request.StatePath
    $report = { param($ProgressEvent) & $hostSetupElevatedSystem.AppendText $hostSetupStatePath ((ConvertTo-Json -InputObject $ProgressEvent -Compress -Depth 5) + "`n") }
    try {
      Assert-HostSetupElevatedTools $Request.Tools
      $session = [hashtable]::Synchronized(@{ LogPath = [string]$Request.LogPath; DownloadFolder = [string]$Request.DownloadFolder; Skip = $false; SkipPath = [string]$Request.SkipPath; Tool = $null; NoWinget = $false })
      $tools = @($Request.Tools)
      $open = Wait-HostSetupWingetSignal $System $session $Request
      for ($index = 0; $index -lt $tools.Count; $index++) {
        if ($open) { $open = [bool](& $System.ProcessExists $Request.MainProcessId) }
        if (-not $open) {
          $message = '主畫面已關閉，沒有安裝：{0}' -f ((@($tools[$index..($tools.Count - 1)]) | ForEach-Object { (Get-HostSetupTool $_).Label }) -join '、')
          Write-HostSetupLog $System $session @('', $message)
          & $report ([ordered]@{ type = 'elevatedFailed'; message = $message })
          return
        }
        [void](Invoke-HostSetupItem $System $session $tools[$index] $report)
      }
      & $report ([ordered]@{ type = 'elevatedFinished' })
    } catch {
      & $report ([ordered]@{ type = 'elevatedFailed'; message = $_.ToString() })
      throw
    }
  }

  function ConvertTo-HostSetupEvent($Value) {
    $copy = [ordered]@{}
    foreach ($property in $Value.PSObject.Properties) { $copy[$property.Name] = $property.Value }
    $copy
  }

  function Add-HostSetupFailedResult($Results, [string]$Tool, [string]$Cause, [string]$Reason, $Report) {
    $Results[$Tool] = New-HostSetupResult (Get-HostSetupTool $Tool) 'failed' $null $Reason $Cause
    Send-HostSetupResult $Report $Results[$Tool]
  }

  # 在主畫面執行：啟動提權程序，準備 winget，讀狀態檔直到它結束，把事件轉給畫面，把「略過這一項」轉給它。
  # 回傳每個工具的結果。拒絕 UAC 時四個工具都記為「未取得系統管理員權限」。
  function Invoke-HostSetupElevatedPhase($System, $Session, [string[]]$Tools, $Report) {
    $results = @{}
    $request = New-HostSetupElevatedRequest $Session $Tools
    $start = & $System.StartElevated $request
    if (-not $start.Started) {
      $reason = if ($start.Refused) { '未取得系統管理員權限' } else { '無法啟動提權的安裝程序：{0}' -f $start.Error }
      Write-HostSetupLog $System $Session @('', ('提權的安裝程序沒有執行：{0}' -f $reason))
      foreach ($tool in $Tools) { Add-HostSetupFailedResult $results $tool 'elevation' $reason $Report }
      return $results
    }
    # UAC 之後才準備 winget（ADR-0018），完成後告訴等待中的提權程序。發生例外時也告訴它，它才不會一直等。
    $winget = '主畫面準備 winget 時發生錯誤'
    try { $winget = Initialize-HostSetupWinget $System $Session $Report }
    finally { & $System.WriteText $request.WingetPath $(if ($winget) { 'unavailable: ' + $winget } else { 'ready' }) }
    # 安全上限：每個項目 20 分鐘，再多 5 分鐘。正常情況下提權程序會先寫出 elevatedFinished 或結束。
    $deadline = (& $System.Now).AddMilliseconds(@($Tools).Count * $HostSetupInstallTimeoutMs + 300000)
    $offset = 0
    $current = $null
    $finished = $false
    $failure = $null
    while ($true) {
      $exited = [bool](& $System.ElevatedExited $start.Handle)
      $text = [string](& $System.ReadText $request.StatePath)
      $end = $text.LastIndexOf("`n")
      if ($end -ge $offset) {
        foreach ($line in ($text.Substring($offset, $end + 1 - $offset) -split "`n")) {
          if (-not $line.Trim()) { continue }
          $progressEvent = ConvertTo-HostSetupEvent ($line | ConvertFrom-Json)
          if ($progressEvent.type -eq 'elevatedFinished') { $finished = $true; continue }
          if ($progressEvent.type -eq 'elevatedFailed') { $failure = [string]$progressEvent.message; continue }
          if ($progressEvent.type -eq 'start') { $current = [string]$progressEvent.tool; $Session.Skip = $false }
          if ($progressEvent.type -eq 'result') {
            $results[[string]$progressEvent.tool] = New-HostSetupResult (Get-HostSetupTool $progressEvent.tool) $progressEvent.outcome $progressEvent.version $progressEvent.reason $progressEvent.cause
          }
          Send-HostSetupEvent $Report $progressEvent
        }
        $offset = $end + 1
      }
      if ($finished -or $exited -or (& $System.Now) -ge $deadline) { break }
      if ($Session.Skip -and $current) {
        & $System.WriteText $request.SkipPath $current
        $Session.Skip = $false
      }
      & $System.Sleep $HostSetupElevatedPollMs
    }
    $reason = if ($failure) { '提權的安裝程序發生錯誤：{0}' -f $failure } else { '提權的安裝程序沒有完成就結束了' }
    foreach ($tool in $Tools) { if (-not $results.ContainsKey($tool)) { Add-HostSetupFailedResult $results $tool 'elevated' $reason $Report } }
    & $System.RemoveFile $request.StatePath
    & $System.RemoveFile $request.SkipPath
    & $System.RemoveFile $request.WingetPath
    $results
  }

  # 安裝流程。Items 是偵測結果，Tools 是要安裝的項目（Get-HostSetupChosenTools）。
  # 回傳七個項目的結果（依安裝順序），最後送出 installFinished 事件（results、logPath）。
  # 事件：start、downloading、downloadProgress、installing、verifying、result、installFinished。
  function Invoke-HostSetupInstall($System, $Session, $Items, [string[]]$Tools, $Report = $null) {
    $plan = New-HostSetupInstallPlan $Tools
    Write-HostSetupLog $System $Session @(('VansPod 使用前準備 {0}' -f (& $System.Now).ToString('yyyy-MM-dd HH:mm:ss')), ('要安裝：{0}' -f ((@($plan.elevated) + @($plan.main)) -join ', ')))
    $results = @{}
    # 第一段：裝給整台電腦的工具，由提權的安裝程序安裝。只有勾了其中一個時才啟動它（只跳出一次 UAC）。
    # 它結束後，從登錄檔重新讀取 PATH，第二段才找得到剛裝的工具。兩段不同時進行。
    if (@($plan.elevated).Count -gt 0) {
      $elevated = Invoke-HostSetupElevatedPhase $System $Session $plan.elevated $Report
      foreach ($tool in $elevated.Keys) { $results[$tool] = $elevated[$tool] }
      & $System.RefreshPath
    }
    # 第二段：裝給登入使用者的工具，在主畫面依序安裝。一個失敗，後面照常繼續。
    # VansPod（npm）最後安裝。這次 Node.js 安裝失敗時不執行 npm。
    foreach ($tool in $plan.main) {
      if ($tool -eq 'vanspod' -and $results.ContainsKey('node') -and $results['node'].outcome -eq 'failed') {
        $reason = '依賴的 Node.js 安裝失敗'
        Write-HostSetupLog $System $Session @('', ('== {0} ==' -f (Get-HostSetupTool $tool).Label), ('結果：失敗：{0}' -f $reason))
        Add-HostSetupFailedResult $results $tool 'dependency' $reason $Report
        continue
      }
      $results[$tool] = Invoke-HostSetupItem $System $Session $tool $Report
    }
    $all = @(foreach ($definition in $HostSetupTools) {
      $item = @($Items) | Where-Object { $_.tool -eq $definition.Id } | Select-Object -First 1
      if ($results.ContainsKey($definition.Id)) { $results[$definition.Id] }
      elseif ($null -ne $item -and $item.readiness -eq 'ready') { New-HostSetupResult $definition 'ready' $item.version }
      else { New-HostSetupResult $definition 'notChosen' }
    })
    Send-HostSetupEvent $Report ([ordered]@{ type = 'installFinished'; results = $all; logPath = $Session.LogPath })
    , $all
  }
}

# 真的 system 物件。引擎只透過它接觸外部；測試注入假的 system。
# 每個操作是一個 script block，呼叫方式為 & $System.<操作> <參數>：
#   Run(Command, Arguments, TimeoutMs, [Control]) -> @{ ExitCode; Output; NotFound; TimedOut; Skipped }
#     Output 是 stdout 加 stderr（UTF-8）。Command 可以是完整路徑。找不到指令時 NotFound；
#     逾時或 Control.Skip 為 $true 時結束程序樹，TimedOut 或 Skipped，ExitCode 為 $null。
#   Download(Url, Destination, TimeoutMs, Control, OnProgress) -> @{ Ok; Status; Error; TimedOut; Skipped }
#     Status 是 HTTP 狀態碼（沒有回應時為 $null，Error 是訊息）。OnProgress 以 (received, total) 呼叫。
#   Signature(Path) -> @{ Status; Subject }   RemoveFile(Path)   Architecture() -> 'AMD64'／'ARM64'／…
#   Now() -> [datetime]   TempFolder() -> 登入使用者的 %TEMP%   AppendText(Path, Text)（UTF-8，無 BOM）   Sleep(Milliseconds)
#   ReadText(Path) -> 文字（檔案不存在時是空字串）   WriteText(Path, Text)（覆寫，UTF-8，無 BOM）
#   RefreshPath()：把登錄檔中系統與使用者 PATH 的新項目加進這個程序的 PATH。   FindCommand(Name) -> PATH 上第一個找到的完整路徑或 $null
#   StartElevated(Request) -> @{ Started; Refused; Error; Handle }：以 RunAs 啟動提權的安裝程序（見引擎的 Invoke-HostSetupElevatedPhase）。
#     Refused 表示使用者拒絕 UAC。只有 New-HostSetupSystem -ElevatedCode 拿到引擎與 system 的程式碼時才能啟動。
#   ElevatedExited(Handle) -> 提權程序是否已經結束。   ProcessExists(Id) -> 這個程序 ID 的程序是否還在（提權程序檢查主畫面）。
#   WindowsBuild() -> Windows 的 build 號碼   FetchJson(Url) -> @{ Ok; Status; Error; Value }
#   ExpandArchive(Zip, Destination) -> 解壓縮後所有檔案的完整路徑   AddAppx(Path, Dependencies) -> @{ Ok; Error }
#   ReadUserPath() -> 登錄檔中使用者 PATH 的原始值（%VAR% 不展開）。   WriteUserPath(Value)：寫回使用者 PATH（REG_EXPAND_SZ）並通知其他程式。
#   Run 與 Download 的 Control 有 SkipPath 與 Tool 時（提權程序），SkipPath 的內容等於 Tool 也算「略過這一項」。
# 新的操作也要加進測試的假 system（src/test/hostSetupEngine.ts）。
# 引擎與 system 的函式在同一個範圍中，名稱不能重複。
# 這些定義要在執行引擎的 runspace 中建立：script block 綁定建立它的 runspace。
$HostSetupSystem = {
  # 目前程序的 PATH，再補上登錄檔中系統與使用者 PATH 裡新的項目（與 src/systemPath.ts 相同）。
  function Update-HostSetupProcessPath {
    $current = @($env:Path -split ';' | Where-Object { $_ })
    $seen = @{}
    foreach ($entry in $current) { $seen[$entry.TrimEnd('\').ToLowerInvariant()] = $true }
    $added = foreach ($scope in 'Machine', 'User') {
      foreach ($entry in @(([string][Environment]::GetEnvironmentVariable('Path', $scope)) -split ';' | Where-Object { $_ })) {
        $key = $entry.TrimEnd('\').ToLowerInvariant()
        if (-not $seen.ContainsKey($key)) { $seen[$key] = $true; $entry }
      }
    }
    $env:Path = (@($current) + @($added)) -join ';'
  }

  # 一個參數依 Windows C 執行階段的規則加上引號。
  function ConvertTo-HostSetupArgument([string]$Value) {
    if ($Value.Length -gt 0 -and $Value -notmatch '[\s"]') { return $Value }
    $text = New-Object Text.StringBuilder
    [void]$text.Append('"')
    $slashes = 0
    foreach ($char in $Value.ToCharArray()) {
      if ($char -eq [char]92) { $slashes++; continue }
      if ($char -eq [char]34) { [void]$text.Append([char]92, 2 * $slashes + 1); $slashes = 0 }
      elseif ($slashes -gt 0) { [void]$text.Append([char]92, $slashes); $slashes = 0 }
      [void]$text.Append($char)
    }
    [void]$text.Append([char]92, 2 * $slashes)
    [void]$text.Append('"')
    $text.ToString()
  }

  # cmd.exe 的引號規則（與 src/windowsEnvironmentSystem.ts 的 cmdQuote 相同）。
  function ConvertTo-HostSetupCmdArgument([string]$Value) {
    if ($Value -match '[\s"&|<>^()%!,;=]') { return '"' + $Value.Replace('"', '""') + '"' }
    $Value
  }

  # 結束整個程序樹（安裝程式常會再啟動子程序）。
  function Stop-HostSetupProcessTree($Process) {
    # 背景 runspace 用 ErrorActionPreference Stop；taskkill 寫到 stderr 時不能讓它變成例外。
    try { & (Join-Path $env:SystemRoot 'System32\taskkill.exe') /PID $Process.Id /T /F 2>&1 | Out-Null } catch { }
    try { [void]$Process.WaitForExit(5000) } catch { }
  }

  # 「略過這一項」：主畫面設定 Control.Skip；提權程序中，主畫面把項目名稱寫進 Control.SkipPath。
  function Test-HostSetupSkipRequested($Control) {
    if ($null -eq $Control) { return $false }
    if ($Control.Skip) { return $true }
    if (-not ($Control.SkipPath -and $Control.Tool)) { return $false }
    try { ([IO.File]::Exists($Control.SkipPath)) -and ([IO.File]::ReadAllText($Control.SkipPath).Trim() -eq $Control.Tool) } catch { $false }
  }

  # Control（可省略）是同步的 hashtable；要求略過時結束程序樹，回傳 Skipped。
  function Invoke-HostSetupProcess([string]$Command, [string[]]$Arguments, [int]$TimeoutMs, $Control = $null) {
    Update-HostSetupProcessPath
    $stopped = @{ ExitCode = $null; Output = ''; NotFound = $false; TimedOut = $false; Skipped = $false }
    if ([IO.Path]::IsPathRooted($Command)) {
      # 完整路徑（例如下載的安裝檔）直接執行；路徑中的 [ ] 不能交給 Get-Command。
      $source = if ([IO.File]::Exists($Command)) { $Command } else { $null }
    } else {
      $source = Get-Command $Command -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 | ForEach-Object { $_.Source }
    }
    if ($null -eq $source) { $stopped.NotFound = $true; return $stopped }
    $info = New-Object Diagnostics.ProcessStartInfo
    if ($source -match '\.(cmd|bat)$') {
      # .cmd／.bat 只能交給 cmd.exe；/v:off 讓路徑中的驚嘆號保持原樣。
      $info.FileName = Join-Path $env:SystemRoot 'System32\cmd.exe'
      $inner = @('"' + $source + '"') + @($Arguments | ForEach-Object { ConvertTo-HostSetupCmdArgument $_ })
      $info.Arguments = '/d /v:off /s /c "' + ($inner -join ' ') + '"'
    } else {
      $info.FileName = $source
      $info.Arguments = (@($Arguments | ForEach-Object { ConvertTo-HostSetupArgument $_ })) -join ' '
    }
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8
    $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    $info.WorkingDirectory = $env:USERPROFILE
    try { $process = [Diagnostics.Process]::Start($info) } catch { $stopped.NotFound = $true; return $stopped }
    # 兩個串流都非同步讀取，避免管線塞滿時互相等待。
    $stdout = $process.StandardOutput.ReadToEndAsync()
    $stderr = $process.StandardError.ReadToEndAsync()
    $clock = [Diagnostics.Stopwatch]::StartNew()
    # 每 200 毫秒檢查一次逾時與「略過這一項」。
    while (-not $process.WaitForExit([int][Math]::Min(200, [Math]::Max(1, $TimeoutMs - $clock.ElapsedMilliseconds)))) {
      if (Test-HostSetupSkipRequested $Control) { Stop-HostSetupProcessTree $process; $stopped.Skipped = $true; return $stopped }
      if ($clock.ElapsedMilliseconds -ge $TimeoutMs) { Stop-HostSetupProcessTree $process; $stopped.TimedOut = $true; return $stopped }
    }
    $process.WaitForExit()
    @{ ExitCode = $process.ExitCode; Output = $stdout.Result + $stderr.Result; NotFound = $false; TimedOut = $false; Skipped = $false }
  }

  function Remove-HostSetupFile([string]$Path) {
    try { if ([IO.File]::Exists($Path)) { [IO.File]::Delete($Path) } } catch { }
  }

  # HTTP 錯誤時 Status 是狀態碼；沒有回應（網路錯誤）時 Error 是訊息。
  function Set-HostSetupWebError($Outcome, $Exception) {
    while ($null -ne $Exception -and -not ($Exception -is [Net.WebException]) -and $null -ne $Exception.InnerException) { $Exception = $Exception.InnerException }
    if ($Exception -is [Net.WebException] -and $null -ne $Exception.Response) { $Outcome.Status = [int]$Exception.Response.StatusCode }
    else { $Outcome.Error = $Exception.Message }
  }

  # 查詢官方網站的 JSON（GitHub API 一定要有 User-Agent）。最多 30 秒。
  function Get-HostSetupJson([string]$Url) {
    $outcome = @{ Ok = $false; Status = $null; Error = $null; Value = $null }
    try {
      $request = [Net.HttpWebRequest]::Create($Url)
      $request.UserAgent = 'VansPod-HostSetup'
      $request.Accept = 'application/json'
      $request.Timeout = 30000
      $response = $request.GetResponse()
      try { $text = (New-Object IO.StreamReader($response.GetResponseStream(), [Text.Encoding]::UTF8)).ReadToEnd() } finally { $response.Dispose() }
      $value = ConvertFrom-Json $text
      # 5.1 把 JSON 陣列包成一個 PSObject；取出陣列本身。
      if ($value -is [array]) { $value = $value.PSObject.BaseObject }
      $outcome.Value = $value
      $outcome.Ok = $true
    } catch { Set-HostSetupWebError $outcome $_.Exception }
    $outcome
  }

  # 解壓縮到 Destination（先清空），回傳所有檔案的完整路徑。
  function Expand-HostSetupArchive([string]$Path, [string]$Destination) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    if ([IO.Directory]::Exists($Destination)) { [IO.Directory]::Delete($Destination, $true) }
    [IO.Compression.ZipFile]::ExtractToDirectory($Path, $Destination)
    @([IO.Directory]::GetFiles($Destination, '*', [IO.SearchOption]::AllDirectories))
  }

  # 安裝 App Installer（winget）給登入的使用者，不需要系統管理員權限。
  function Add-HostSetupAppx([string]$Path, [string[]]$Dependencies) {
    try {
      Add-AppxPackage -Path $Path -DependencyPath $Dependencies -ErrorAction Stop
      @{ Ok = $true; Error = $null }
    } catch { @{ Ok = $false; Error = $_.Exception.Message } }
  }

  # 下載到 Destination，回報進度。逾時、略過、HTTP 錯誤與下載不完整都刪除未完成的檔案。
  function Save-HostSetupDownload([string]$Url, [string]$Destination, [int]$TimeoutMs, $Control, $OnProgress) {
    $outcome = @{ Ok = $false; Status = $null; Error = $null; TimedOut = $false; Skipped = $false }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $response = $null
    $output = $null
    try {
      [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Destination))
      $request = [Net.HttpWebRequest]::Create($Url)
      $request.UserAgent = 'VansPod-HostSetup'
      $request.Timeout = 30000
      $request.ReadWriteTimeout = 30000
      $response = $request.GetResponse()
      $total = $response.ContentLength
      $stream = $response.GetResponseStream()
      $output = [IO.File]::Create($Destination)
      $buffer = New-Object byte[] 65536
      $received = [long]0
      $reported = [Diagnostics.Stopwatch]::StartNew()
      while (($count = $stream.Read($buffer, 0, $buffer.Length)) -gt 0) {
        $output.Write($buffer, 0, $count)
        $received += $count
        if (Test-HostSetupSkipRequested $Control) { $outcome.Skipped = $true; break }
        if ($clock.ElapsedMilliseconds -ge $TimeoutMs) { $outcome.TimedOut = $true; break }
        if ($null -ne $OnProgress -and $reported.ElapsedMilliseconds -ge 250) { & $OnProgress $received $total; $reported.Restart() }
      }
      if (-not ($outcome.Skipped -or $outcome.TimedOut)) {
        if ($received -eq 0 -or ($total -ge 0 -and $received -ne $total)) { $outcome.Error = '下載未完成' }
        else {
          $outcome.Ok = $true
          if ($null -ne $OnProgress) { & $OnProgress $received $total }
        }
      }
    } catch {
      Set-HostSetupWebError $outcome $_.Exception
    } finally {
      if ($null -ne $output) { $output.Dispose() }
      if ($null -ne $response) { $response.Dispose() }
    }
    if (-not $outcome.Ok) { Remove-HostSetupFile $Destination }
    $outcome
  }

  # Authenticode 簽章（與 src/windowsEnvironmentSystem.ts 相同）。任何錯誤都是 UnknownError。
  function Get-HostSetupSignature([string]$Path) {
    try {
      $signature = Get-AuthenticodeSignature -LiteralPath $Path -ErrorAction Stop
      @{ Status = [string]$signature.Status; Subject = [string]$signature.SignerCertificate.Subject }
    } catch { @{ Status = 'UnknownError'; Subject = '' } }
  }

  function Add-HostSetupText([string]$Path, [string]$Text) {
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path))
    [IO.File]::AppendAllText($Path, $Text, (New-Object Text.UTF8Encoding($false)))
  }

  # 狀態檔可能正被提權程序寫入，所以以 ReadWrite 共用模式開啟。
  function Read-HostSetupText([string]$Path) {
    try {
      $stream = New-Object IO.FileStream($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
      try { (New-Object IO.StreamReader($stream, (New-Object Text.UTF8Encoding($false)))).ReadToEnd() } finally { $stream.Dispose() }
    } catch { '' }
  }

  # 使用者 PATH 以登錄檔 API 讀寫，%VAR% 保持不展開（GetEnvironmentVariable 會展開，寫回就固定了）。
  function Read-HostSetupUserPath {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
    if ($null -eq $key) { return '' }
    try { [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) } finally { $key.Dispose() }
  }

  # 寫入後通知其他程式（WM_SETTINGCHANGE "Environment"），之後開的終端機才有新的 PATH。
  function Write-HostSetupUserPath([string]$Value) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
    try { $key.SetValue('Path', $Value, [Microsoft.Win32.RegistryValueKind]::ExpandString) } finally { $key.Dispose() }
    if (-not ('HostSetup.Broadcast' -as [type])) {
      Add-Type -Namespace HostSetup -Name Broadcast -MemberDefinition '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern System.IntPtr SendMessageTimeout(System.IntPtr window, uint message, System.UIntPtr wParam, string lParam, uint flags, uint timeout, out System.UIntPtr result);'
    }
    $result = [UIntPtr]::Zero
    [void][HostSetup.Broadcast]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result)
  }

  function Find-HostSetupCommand([string]$Name) {
    Update-HostSetupProcessPath
    $found = Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $found) { return $null }
    $found.Source
  }

  # PowerShell 單引號字串。PowerShell 也把 ‘ ’ ‚ ‛ 當成單引號，所以一起加倍。
  function ConvertTo-HostSetupQuoted([string]$Value) {
    "'" + [regex]::Replace($Value, "['‘’‚‛]", '$0$0') + "'"
  }

  # 程式碼去掉註解（用 PowerShell 自己的 tokenizer，所以字串中的 # 不受影響）。
  function Remove-HostSetupComments([string]$Code) {
    $tokens = $null
    $errors = $null
    [void][Management.Automation.Language.Parser]::ParseInput($Code, [ref]$tokens, [ref]$errors)
    $text = New-Object Text.StringBuilder($Code)
    foreach ($token in @($tokens | Where-Object { $_.Kind -eq 'Comment' } | Sort-Object { $_.Extent.StartOffset } -Descending)) {
      [void]$text.Remove($token.Extent.StartOffset, $token.Extent.EndOffset - $token.Extent.StartOffset)
    }
    $text.ToString()
  }

  # 位元組每 14 位元放進一個 U+4000 到 U+7FFF 的字元。這些字元不是引號，也不是 surrogate，
  # 在 UTF-16 中每個字元只佔 2 個位元組，所以比 base64 的字串短一半以上。
  function ConvertTo-HostSetupPackedText([byte[]]$Bytes) {
    $text = New-Object Text.StringBuilder
    $acc = 0
    $bits = 0
    foreach ($byte in $Bytes) {
      $acc = ($acc -shl 8) -bor $byte
      $bits += 8
      while ($bits -ge 14) { $bits -= 14; [void]$text.Append([char](0x4000 + (($acc -shr $bits) -band 0x3FFF))) }
      $acc = $acc -band ((1 -shl $bits) - 1)
    }
    if ($bits -gt 0) { [void]$text.Append([char](0x4000 + (($acc -shl (14 - $bits)) -band 0x3FFF))) }
    $text.ToString()
  }

  # 提權程序的 -EncodedCommand：Code（引擎與 system 的程式碼）加上 Invoke-HostSetupElevatedMain 與參數。
  # 命令列最多 32767 個字元，所以程式碼先去掉註解、以 gzip 壓縮，再以 14 位元的字元放在一個小的啟動程式中。
  # 程式碼只來自這個程序的記憶體，不經過使用者可以換掉的檔案。
  function New-HostSetupElevatedCommand([string]$Code, $Request) {
    Assert-HostSetupElevatedTools $Request.Tools
    Assert-HostSetupProcessId $Request.MainProcessId
    $tools = (@($Request.Tools) | ForEach-Object { ConvertTo-HostSetupQuoted $_ }) -join ','
    $call = 'Invoke-HostSetupElevatedMain -Tools @({0}) -StatePath {1} -SkipPath {2} -WingetPath {3} -LogPath {4} -DownloadFolder {5} -MainProcessId {6}' -f $tools,
      (ConvertTo-HostSetupQuoted $Request.StatePath), (ConvertTo-HostSetupQuoted $Request.SkipPath), (ConvertTo-HostSetupQuoted $Request.WingetPath),
      (ConvertTo-HostSetupQuoted $Request.LogPath), (ConvertTo-HostSetupQuoted $Request.DownloadFolder), [int]$Request.MainProcessId
    $bytes = (New-Object Text.UTF8Encoding($false)).GetBytes((Remove-HostSetupComments $Code) + "`n" + $call + "`n")
    $buffer = New-Object IO.MemoryStream
    $zip = New-Object IO.Compression.GZipStream($buffer, [IO.Compression.CompressionMode]::Compress)
    $zip.Write($bytes, 0, $bytes.Length)
    $zip.Dispose()
    $packed = $buffer.ToArray()
    $bootstrap = "`$ErrorActionPreference = 'Stop'; `$ProgressPreference = 'SilentlyContinue'; " +
      "`$s = '$(ConvertTo-HostSetupPackedText $packed)'; `$b = New-Object byte[] $($packed.Length); `$a = 0; `$n = 0; `$i = 0; " +
      "foreach (`$h in `$s.ToCharArray()) { `$a = (`$a -shl 14) -bor ([int]`$h - 0x4000); `$n += 14; while (`$n -ge 8 -and `$i -lt `$b.Length) { `$n -= 8; `$b[`$i++] = (`$a -shr `$n) -band 255 }; `$a = `$a -band ((1 -shl `$n) - 1) }; " +
      "`$z = New-Object IO.Compression.GZipStream((New-Object IO.MemoryStream(,`$b)), [IO.Compression.CompressionMode]::Decompress); " +
      "`$c = (New-Object IO.StreamReader(`$z, (New-Object Text.UTF8Encoding(`$false)))).ReadToEnd(); . ([ScriptBlock]::Create(`$c))"
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($bootstrap))
    if ($encoded.Length -gt 30000) { throw ('提權程序的命令太長（{0} 個字元）' -f $encoded.Length) }
    $encoded
  }

  # 提權程序的進入點（在 -EncodedCommand 中呼叫）。
  function Invoke-HostSetupElevatedMain([string[]]$Tools, [string]$StatePath, [string]$SkipPath, [string]$WingetPath, [string]$LogPath, [string]$DownloadFolder, [int]$MainProcessId) {
    # 提權程序的 PSModulePath 可能有 PowerShell 7 的資料夾，會讓 5.1 載入不了自己的模組（例如簽章檢查）。
    $env:PSModulePath = [Environment]::GetEnvironmentVariable('PSModulePath', 'Machine')
    Enable-HostSetupTls12
    Invoke-HostSetupElevatedInstall -System (New-HostSetupSystem) -Request @{ Tools = @($Tools); StatePath = $StatePath; SkipPath = $SkipPath; WingetPath = $WingetPath; LogPath = $LogPath; DownloadFolder = $DownloadFolder; MainProcessId = $MainProcessId }
  }

  # 使用者拒絕 UAC：Win32 錯誤 1223（ERROR_CANCELLED）。不比對訊息文字，因為訊息依語言不同。
  function Test-HostSetupUacRefused($Exception) {
    while ($null -ne $Exception) {
      if ($Exception -is [ComponentModel.Win32Exception] -and $Exception.NativeErrorCode -eq 1223) { return $true }
      $Exception = $Exception.InnerException
    }
    $false
  }

  function Start-HostSetupElevated([string]$Code, $Request) {
    $failed = @{ Started = $false; Refused = $false; Error = $null; Handle = $null }
    if (-not $Code) { $failed.Error = '沒有提權程序的程式碼'; return $failed }
    try { $encoded = New-HostSetupElevatedCommand $Code $Request } catch { $failed.Error = $_.ToString(); return $failed }
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    try {
      $process = Start-Process -FilePath $powershell -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', $encoded) -Verb RunAs -WindowStyle Hidden -PassThru -ErrorAction Stop
      @{ Started = $true; Refused = $false; Error = $null; Handle = $process }
    } catch {
      if (Test-HostSetupUacRefused $_.Exception) { $failed.Refused = $true } else { $failed.Error = $_.Exception.Message }
      $failed
    }
  }

  # 沒有 Handle 或無法查詢時回傳 $false；主畫面仍會在狀態檔寫出 elevatedFinished 或時間到時停止等待。
  function Test-HostSetupElevatedExited($Handle) {
    if ($null -eq $Handle) { return $false }
    try { [bool]$Handle.HasExited } catch { $false }
  }

  # 下載前啟用 TLS 1.2（ADR-0018）：舊的 Windows 10 預設不一定有。主畫面與提權程序一開始都呼叫它。
  function Enable-HostSetupTls12 {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  }

  # ElevatedCode：引擎與 system 的程式碼，主畫面用它啟動提權程序。提權程序自己不需要。
  function New-HostSetupSystem([string]$ElevatedCode = '') {
    Enable-HostSetupTls12
    # StartElevated 要記住 ElevatedCode，所以是 closure；closure 中的函式不一定找得到，所以先取出函式本身。
    $startElevated = ${function:Start-HostSetupElevated}
    @{
      StartElevated = { param($Request) & $startElevated $ElevatedCode $Request }.GetNewClosure()
      ElevatedExited = { param($Handle) Test-HostSetupElevatedExited $Handle }
      ProcessExists = { param([int]$Id) $null -ne (Get-Process -Id $Id -ErrorAction SilentlyContinue) }
      ReadText = { param([string]$Path) Read-HostSetupText $Path }
      WriteText = { param([string]$Path, [string]$Text) [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path)); [IO.File]::WriteAllText($Path, $Text, (New-Object Text.UTF8Encoding($false))) }
      RefreshPath = { Update-HostSetupProcessPath }
      FindCommand = { param([string]$Name) Find-HostSetupCommand $Name }
      ReadUserPath = { Read-HostSetupUserPath }
      WriteUserPath = { param([string]$Value) Write-HostSetupUserPath $Value }
      Run = { param([string]$Command, [string[]]$Arguments, [int]$TimeoutMs, $Control = $null) Invoke-HostSetupProcess $Command $Arguments $TimeoutMs $Control }
      Download = { param([string]$Url, [string]$Destination, [int]$TimeoutMs, $Control, $OnProgress) Save-HostSetupDownload $Url $Destination $TimeoutMs $Control $OnProgress }
      Signature = { param([string]$Path) Get-HostSetupSignature $Path }
      WindowsBuild = { [Environment]::OSVersion.Version.Build }
      FetchJson = { param([string]$Url) Get-HostSetupJson $Url }
      ExpandArchive = { param([string]$Path, [string]$Destination) Expand-HostSetupArchive $Path $Destination }
      AddAppx = { param([string]$Path, [string[]]$Dependencies) Add-HostSetupAppx $Path $Dependencies }
      RemoveFile = { param([string]$Path) Remove-HostSetupFile $Path }
      # 32 位元程序在 64 位元 Windows 上時，PROCESSOR_ARCHITEW6432 才是真的架構。
      Architecture = { if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE } }
      Now = { Get-Date }
      TempFolder = { [IO.Path]::GetTempPath().TrimEnd('\') }
      AppendText = { param([string]$Path, [string]$Text) Add-HostSetupText $Path $Text }
      Sleep = { param([int]$Milliseconds) Start-Sleep -Milliseconds $Milliseconds }
    }
  }
}

. $HostSetupEngine
. $HostSetupSystem
if ($Mode -eq 'test') { return }

# ---------------------------------------------------------------------------
# 畫面：WPF 視窗。只呼叫引擎，並依引擎回報的事件更新。偵測在背景 runspace 中執行，視窗保持可以操作。
# 深色主題的每個顏色都寫死，不跟著 Windows 的淺色或深色設定切換。
# ---------------------------------------------------------------------------
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase

$HostSetupColors = @{
  Background = '#0C0C0E'; Card = '#252528'; CardLine = '#404044'; Text = '#F5F5F7'; Muted = '#98989D'
  Accent = '#F8C000'; OnAccent = '#1C1C1E'; Ready = '#6EE7B7'; Repair = '#FBBF24'; Error = '#FF453A'
}
$HostSetupFont = 'Microsoft JhengHei UI, Microsoft JhengHei'

# 工具圖示：simple-icons（CC0-1.0）的 SVG path，與 src/environmentIcons.ts 相同。VansPod 用 logo。
$HostSetupIcons = @{
  uv = 'm0 .1058.0504 11.9496.0403 9.5597c.0055 1.3199 1.08 2.3854 2.4 2.3798l9.5596-.0403 5.9749-.0252.6075-.0026c1.316-.0056 2.3799-1.0963 2.3799-2.4123h1.0946v2.3894L24 23.9042 23.8992.005 12.9056.0513l.0463 9.5245v5.9637h-1.9583L11.04 9.584 10.9936.0594Z'
  git = 'M13.09 23.549a1.54 1.54 0 0 1-2.18 0L.451 13.089a1.54 1.54 0 0 1 0-2.179l7.191-7.19 2.733 2.733a1.85 1.85 0 0 0 .964 2.326v6.66a1.849 1.849 0 1 0 1.54 0V8.957l2.508 2.508a1.85 1.85 0 1 0 1.09-1.09l-2.634-2.634a1.85 1.85 0 0 0-2.378-2.377L8.73 2.63 10.91.451a1.54 1.54 0 0 1 2.179 0l10.459 10.46a1.54 1.54 0 0 1 0 2.179z'
  node = 'M11.998,24c-0.321,0-0.641-0.084-0.922-0.247l-2.936-1.737c-0.438-0.245-0.224-0.332-0.08-0.383 c0.585-0.203,0.703-0.25,1.328-0.604c0.065-0.037,0.151-0.023,0.218,0.017l2.256,1.339c0.082,0.045,0.197,0.045,0.272,0l8.795-5.076 c0.082-0.047,0.134-0.141,0.134-0.238V6.921c0-0.099-0.053-0.192-0.137-0.242l-8.791-5.072c-0.081-0.047-0.189-0.047-0.271,0 L3.075,6.68C2.99,6.729,2.936,6.825,2.936,6.921v10.15c0,0.097,0.054,0.189,0.139,0.235l2.409,1.392 c1.307,0.654,2.108-0.116,2.108-0.89V7.787c0-0.142,0.114-0.253,0.256-0.253h1.115c0.139,0,0.255,0.112,0.255,0.253v10.021 c0,1.745-0.95,2.745-2.604,2.745c-0.508,0-0.909,0-2.026-0.551L2.28,18.675c-0.57-0.329-0.922-0.945-0.922-1.604V6.921 c0-0.659,0.353-1.275,0.922-1.603l8.795-5.082c0.557-0.315,1.296-0.315,1.848,0l8.794,5.082c0.57,0.329,0.924,0.944,0.924,1.603 v10.15c0,0.659-0.354,1.273-0.924,1.604l-8.794,5.078C12.643,23.916,12.324,24,11.998,24z M19.099,13.993 c0-1.9-1.284-2.406-3.987-2.763c-2.731-0.361-3.009-0.548-3.009-1.187c0-0.528,0.235-1.233,2.258-1.233 c1.807,0,2.473,0.389,2.747,1.607c0.024,0.115,0.129,0.199,0.247,0.199h1.141c0.071,0,0.138-0.031,0.186-0.081 c0.048-0.054,0.074-0.123,0.067-0.196c-0.177-2.098-1.571-3.076-4.388-3.076c-2.508,0-4.004,1.058-4.004,2.833 c0,1.925,1.488,2.457,3.895,2.695c2.88,0.282,3.103,0.703,3.103,1.269c0,0.983-0.789,1.402-2.642,1.402 c-2.327,0-2.839-0.584-3.011-1.742c-0.02-0.124-0.126-0.215-0.253-0.215h-1.137c-0.141,0-0.254,0.112-0.254,0.253 c0,1.482,0.806,3.248,4.655,3.248C17.501,17.007,19.099,15.91,19.099,13.993z'
  pwsh = 'M23.181 2.974c.568 0 .923.463.792 1.035l-3.659 15.982c-.13.572-.697 1.035-1.265 1.035H.819c-.568 0-.923-.463-.792-1.035L3.686 4.009c.13-.572.697-1.035 1.265-1.035zm-8.375 9.346c.251-.394.227-.905-.09-1.243L9.122 5.125c-.38-.404-1.037-.407-1.466-.003-.429.402-.468 1.056-.088 1.46l4.662 4.96v.11l-7.42 5.374c-.45.327-.533.977-.187 1.453.346.476.991.597 1.44.27l8.229-5.91c.28-.196.438-.365.514-.52zm-2.796 4.399a.928.928 0 00-.934.923c0 .51.418.923.934.923h4.433a.928.928 0 00.934-.923.928.928 0 00-.934-.923z'
  vscode = 'M23.15 2.587L18.21.21a1.494 1.494 0 0 0-1.705.29l-9.46 8.63-4.12-3.128a.999.999 0 0 0-1.276.057L.327 7.261A1 1 0 0 0 .326 8.74L3.899 12 .326 15.26a1 1 0 0 0 .001 1.479L1.65 17.94a.999.999 0 0 0 1.276.057l4.12-3.128 9.46 8.63a1.492 1.492 0 0 0 1.704.29l4.942-2.377A1.5 1.5 0 0 0 24 20.06V3.939a1.5 1.5 0 0 0-.85-1.352zm-5.146 14.861L10.826 12l7.178-5.448v10.896z'
  gh = 'M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12'
}

$HostSetupWindowXaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="VansPod 使用前準備" Width="760" Height="840" MinWidth="620" MinHeight="560"
        WindowStartupLocation="CenterScreen" Background="#0C0C0E" Foreground="#F5F5F7"
        FontFamily="Microsoft JhengHei UI, Microsoft JhengHei" FontSize="14"
        TextOptions.TextFormattingMode="Display" UseLayoutRounding="True">
  <Window.Resources>
    <Style x:Key="PrimaryButton" TargetType="Button">
      <Setter Property="Foreground" Value="#1C1C1E"/>
      <Setter Property="Background" Value="#F8C000"/>
      <Setter Property="FontWeight" Value="Bold"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="Box" Background="{TemplateBinding Background}" CornerRadius="10" Padding="22,10">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Box" Property="Opacity" Value="0.88"/></Trigger>
              <Trigger Property="IsEnabled" Value="False"><Setter TargetName="Box" Property="Opacity" Value="0.4"/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="SecondaryButton" TargetType="Button" BasedOn="{StaticResource PrimaryButton}">
      <Setter Property="Foreground" Value="#F5F5F7"/>
      <Setter Property="Background" Value="#2C2C2E"/>
      <Setter Property="FontWeight" Value="Normal"/>
    </Style>
  </Window.Resources>
  <Grid Margin="28,24,28,22">
    <Grid.RowDefinitions>
      <RowDefinition Height="Auto"/>
      <RowDefinition Height="Auto"/>
      <RowDefinition Height="*"/>
      <RowDefinition Height="Auto"/>
    </Grid.RowDefinitions>
    <StackPanel Grid.Row="0" Orientation="Horizontal">
      <Border Width="56" Height="56" CornerRadius="14" Background="#1C1C1E" ClipToBounds="True">
        <Image x:Name="Logo" Width="56" Height="56" RenderOptions.BitmapScalingMode="HighQuality"/>
      </Border>
      <StackPanel Margin="16,0,0,0" VerticalAlignment="Center">
        <TextBlock Text="VansPod 使用前準備" FontSize="24" FontWeight="Bold"/>
        <TextBlock Text="檢查並安裝使用 VansPod 需要的工具" Foreground="#98989D" Margin="0,4,0,0"/>
      </StackPanel>
    </StackPanel>
    <Border Grid.Row="1" Margin="0,20,0,14" Padding="14,10" CornerRadius="10" Background="#1C1C1E">
      <TextBlock x:Name="StatusText" Text="正在偵測電腦中的工具…" TextWrapping="Wrap"/>
    </Border>
    <ScrollViewer Grid.Row="2" VerticalScrollBarVisibility="Auto">
      <StackPanel x:Name="CardList"/>
    </ScrollViewer>
    <DockPanel Grid.Row="3" Margin="0,16,0,0" LastChildFill="False">
      <Button x:Name="CloseButton" DockPanel.Dock="Right" Content="關閉" Style="{StaticResource SecondaryButton}" Margin="10,0,0,0"/>
      <Button x:Name="InstallButton" DockPanel.Dock="Right" Content="安裝" Style="{StaticResource PrimaryButton}" IsEnabled="False"/>
      <Button x:Name="SkipButton" DockPanel.Dock="Right" Content="略過這一項" Style="{StaticResource SecondaryButton}" Visibility="Collapsed"/>
      <Button x:Name="OpenLogButton" DockPanel.Dock="Left" Content="開啟紀錄" Style="{StaticResource SecondaryButton}" Visibility="Collapsed"/>
    </DockPanel>
  </Grid>
</Window>
'@

# 一張卡片：勾選框、圖示、名稱、版本或原因、狀態標籤。
$HostSetupCardXaml = @'
<Border xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Background="#252528" BorderBrush="#404044" BorderThickness="1" CornerRadius="12" Padding="16,10" Margin="0,0,0,8">
  <Grid>
    <Grid.ColumnDefinitions>
      <ColumnDefinition Width="Auto"/>
      <ColumnDefinition Width="Auto"/>
      <ColumnDefinition Width="*"/>
      <ColumnDefinition Width="Auto"/>
    </Grid.ColumnDefinitions>
    <CheckBox x:Name="Choice" Grid.Column="0" VerticalAlignment="Center" Margin="0,0,14,0" Visibility="Collapsed"/>
    <Border Grid.Column="1" Width="40" Height="40" CornerRadius="10" Background="#1C1C1E" Margin="0,0,14,0">
      <Grid>
        <Viewbox x:Name="IconBox" Width="22" Height="22"><Path x:Name="Icon" Fill="#F5F5F7"/></Viewbox>
        <Image x:Name="IconImage" Width="40" Height="40" Visibility="Collapsed" RenderOptions.BitmapScalingMode="HighQuality"/>
      </Grid>
    </Border>
    <StackPanel Grid.Column="2" VerticalAlignment="Center">
      <TextBlock x:Name="Name" FontSize="16" FontWeight="SemiBold" Foreground="#F5F5F7"/>
      <TextBlock x:Name="Detail" Foreground="#98989D" Margin="0,3,0,0" TextWrapping="Wrap"/>
    </StackPanel>
    <Border x:Name="Badge" Grid.Column="3" CornerRadius="999" Padding="12,4" Margin="12,0,0,0" VerticalAlignment="Center" BorderThickness="1" BorderBrush="#404044">
      <TextBlock x:Name="BadgeText" Text="偵測中" FontSize="13" Foreground="#98989D"/>
    </Border>
  </Grid>
</Border>
'@

function ConvertTo-HostSetupBrush([string]$Color) {
  $brush = New-Object Windows.Media.SolidColorBrush ([Windows.Media.ColorConverter]::ConvertFromString($Color))
  $brush.Freeze()
  $brush
}

function New-HostSetupLogo {
  $stream = New-Object IO.MemoryStream (, [Convert]::FromBase64String($HostSetupLogoBase64))
  $image = New-Object Windows.Media.Imaging.BitmapImage
  $image.BeginInit()
  $image.CacheOption = [Windows.Media.Imaging.BitmapCacheOption]::OnLoad
  $image.StreamSource = $stream
  $image.EndInit()
  $image.Freeze()
  $image
}

# 雙擊 .cmd 時，藏起後面的主控台視窗；從終端機執行時不藏。Windows Terminal 中可能藏不起來。
# 標題列改成深色（Windows 10 20H1 以後是屬性 20，之前是 19）。這些都只影響外觀，失敗時略過。
function Initialize-HostSetupNative {
  try {
    Add-Type -Namespace HostSetup -Name Native -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern System.IntPtr GetConsoleWindow();
[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr window, int command);
[DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(System.IntPtr window, int attribute, ref int value, int size);
'@
  } catch { }
}

function Hide-HostSetupConsole {
  try {
    $shell = Get-CimInstance Win32_Process -Filter ('ProcessId = {0}' -f $PID)
    $cmd = Get-CimInstance Win32_Process -Filter ('ProcessId = {0}' -f $shell.ParentProcessId)
    $starter = Get-CimInstance Win32_Process -Filter ('ProcessId = {0}' -f $cmd.ParentProcessId)
    if ($cmd.Name -eq 'cmd.exe' -and $null -ne $starter -and $starter.Name -eq 'explorer.exe') {
      [void][HostSetup.Native]::ShowWindow([HostSetup.Native]::GetConsoleWindow(), 0)
    }
  } catch { }
}

function Set-HostSetupDarkTitleBar($Window) {
  try {
    $handle = (New-Object Windows.Interop.WindowInteropHelper $Window).Handle
    $on = 1
    if ([HostSetup.Native]::DwmSetWindowAttribute($handle, 20, [ref]$on, 4) -ne 0) { [void][HostSetup.Native]::DwmSetWindowAttribute($handle, 19, [ref]$on, 4) }
  } catch { }
}

$HostSetupBadges = @{
  ready = @{ Text = '已就緒'; Color = 'Ready' }
  needsRepair = @{ Text = '需要修復'; Color = 'Repair' }
  missing = @{ Text = '未安裝'; Color = 'Muted' }
}

function New-HostSetupCard($Definition, $Logo) {
  $card = [Windows.Markup.XamlReader]::Parse($HostSetupCardXaml)
  $parts = @{ Root = $card }
  foreach ($name in 'Choice', 'IconBox', 'Icon', 'IconImage', 'Name', 'Detail', 'Badge', 'BadgeText') { $parts[$name] = $card.FindName($name) }
  $parts.Name.Text = $Definition.Label
  $parts.Choice.Tag = $Definition.Id
  if ($HostSetupIcons.ContainsKey($Definition.Id)) {
    $parts.Icon.Data = [Windows.Media.Geometry]::Parse('F1 ' + $HostSetupIcons[$Definition.Id])
  } else {
    $parts.IconBox.Visibility = 'Collapsed'
    $parts.IconImage.Visibility = 'Visible'
    $parts.IconImage.Source = $Logo
  }
  $parts
}

# 偵測結果寫進卡片：已就緒顯示版本；需要修復顯示原因；未安裝顯示原因（例如找不到 git）。
function Set-HostSetupCardReadiness($Card, $Readiness) {
  $badge = $HostSetupBadges[[string]$Readiness.readiness]
  $Card.BadgeText.Text = $badge.Text
  $Card.BadgeText.Foreground = ConvertTo-HostSetupBrush $HostSetupColors[$badge.Color]
  $Card.Badge.BorderBrush = ConvertTo-HostSetupBrush $HostSetupColors[$badge.Color]
  $lines = @()
  if ($Readiness.version) { $lines += [string]$Readiness.version }
  if ($Readiness.readiness -ne 'ready' -and $Readiness.reason) { $lines += [string]$Readiness.reason }
  $Card.Detail.Text = $lines -join "`n"
  $color = if ($Readiness.readiness -eq 'needsRepair') { 'Repair' } else { 'Muted' }
  $Card.Detail.Foreground = ConvertTo-HostSetupBrush $HostSetupColors[$color]
}

function Set-HostSetupCardChecking($Card) {
  $Card.BadgeText.Text = '偵測中…'
  $Card.BadgeText.Foreground = ConvertTo-HostSetupBrush $HostSetupColors.Accent
  $Card.Badge.BorderBrush = ConvertTo-HostSetupBrush $HostSetupColors.Accent
}

# 背景 runspace 的工作：定義引擎與真的 system，偵測七個項目，把事件放進佇列。
$HostSetupDetectionJob = {
  param([string]$EngineCode, [string]$SystemCode, $Queue)
  $ErrorActionPreference = 'Stop'
  try {
    . ([ScriptBlock]::Create($EngineCode))
    . ([ScriptBlock]::Create($SystemCode))
    $report = { param($ProgressEvent) $Queue.Enqueue($ProgressEvent) }.GetNewClosure()
    $items = @(Invoke-HostSetupDetection -System (New-HostSetupSystem) -Report $report)
    $Queue.Enqueue(@{ type = 'detectionFinished'; items = $items })
  } catch {
    $Queue.Enqueue(@{ type = 'failed'; message = $_.ToString() })
  }
}

# 背景 runspace 的工作：依序安裝勾選的項目，把事件放進佇列。最後一個事件是 installFinished。
$HostSetupInstallJob = {
  param([string]$EngineCode, [string]$SystemCode, $Queue, $Session, $Items, [string[]]$Tools)
  $ErrorActionPreference = 'Stop'
  try {
    . ([ScriptBlock]::Create($EngineCode))
    . ([ScriptBlock]::Create($SystemCode))
    $report = { param($ProgressEvent) $Queue.Enqueue($ProgressEvent) }.GetNewClosure()
    # 提權程序執行同一份引擎與 system 的程式碼。
    $system = New-HostSetupSystem -ElevatedCode ($EngineCode + "`n" + $SystemCode)
    [void](Invoke-HostSetupInstall -System $system -Session $Session -Items $Items -Tools $Tools -Report $report)
  } catch {
    $Queue.Enqueue(@{ type = 'failed'; message = $_.ToString() })
  }
}

# 在新的背景 runspace 中執行 Job。畫面執行緒不等它，只從佇列讀事件。
function Start-HostSetupWorker($Ui, $Job, [object[]]$Arguments) {
  $runspace = [RunspaceFactory]::CreateRunspace()
  $runspace.ApartmentState = 'MTA'
  $runspace.Open()
  $worker = [PowerShell]::Create()
  $worker.Runspace = $runspace
  [void]$worker.AddScript($Job.ToString())
  foreach ($argument in $Arguments) { [void]$worker.AddArgument($argument) }
  $Ui.Worker = $worker
  $Ui.Handle = $worker.BeginInvoke()
}

# 按「安裝」：鎖住勾選框，在背景安裝，畫面顯示目前的項目與「略過這一項」。
function Start-HostSetupInstall($Ui) {
  $tools = @(Get-HostSetupChosenTools -Selection $Ui.Selection)
  if ($tools.Count -eq 0) { return }
  $Ui.Session = New-HostSetupSession -System (New-HostSetupSystem)
  $Ui.Phase = 'install'
  foreach ($card in $Ui.Cards.Values) { $card.Choice.IsEnabled = $false }
  foreach ($tool in $tools) { Set-HostSetupCardBadge $Ui.Cards[$tool] '等待安裝' 'Muted' }
  $Ui.InstallButton.Visibility = 'Collapsed'
  $Ui.SkipButton.Visibility = 'Visible'
  $Ui.SkipButton.IsEnabled = $false
  Set-HostSetupStatus $Ui '正在準備安裝…'
  Start-HostSetupWorker $Ui $HostSetupInstallJob @($HostSetupEngine.ToString(), $HostSetupSystem.ToString(), $Ui.Queue, $Ui.Session, $Ui.Items, [string[]]$tools)
}

# 建立視窗與七張卡片，還沒有事件處理。-Mode view 的測試用它檢查畫面依事件顯示的內容。
function New-HostSetupUi {
  $window = [Windows.Markup.XamlReader]::Parse($HostSetupWindowXaml)
  $ui = @{ Window = $window; Cards = @{}; Selection = $null; Items = $null; Phase = 'detect'; Session = $null; Current = $null; Notice = ''; Queue = $null; Worker = $null }
  foreach ($name in 'Logo', 'StatusText', 'CardList', 'InstallButton', 'CloseButton', 'SkipButton', 'OpenLogButton') { $ui[$name] = $window.FindName($name) }
  $ui.LogoImage = New-HostSetupLogo
  $ui.Logo.Source = $ui.LogoImage
  $window.Icon = $ui.LogoImage
  foreach ($definition in $HostSetupTools) {
    $card = New-HostSetupCard $definition $ui.LogoImage
    $ui.Cards[$definition.Id] = $card
    [void]$ui.CardList.Children.Add($card.Root)
  }
  $ui
}

function Show-HostSetupWindow {
  Initialize-HostSetupNative
  Hide-HostSetupConsole
  $ui = New-HostSetupUi
  $window = $ui.Window

  foreach ($card in $ui.Cards.Values) {
    $card.Choice.Add_Click({
      param($sender, $eventArgs)
      try {
        $ui.Selection = Set-HostSetupChoice -Selection $ui.Selection -Tool ([string]$sender.Tag) -Checked ([bool]$sender.IsChecked)
        Update-HostSetupChoices $ui
      } catch { Set-HostSetupStatus $ui ('發生錯誤：{0}' -f $_) 'Error' }
    })
  }

  $ui.CloseButton.Add_Click({ $ui.Window.Close() })
  $ui.InstallButton.Add_Click({
    try { Start-HostSetupInstall $ui } catch { Set-HostSetupStatus $ui ('發生錯誤：{0}' -f $_) 'Error' }
  })
  # 「略過這一項」：只設定要求，背景的引擎結束目前項目的程序樹，記為失敗，再繼續下一項。
  $ui.SkipButton.Add_Click({
    try {
      Request-HostSetupSkip $ui.Session
      $ui.SkipButton.IsEnabled = $false
      Set-HostSetupStatus $ui ('正在略過 {0}…' -f $ui.Current) 'Repair'
    } catch { Set-HostSetupStatus $ui ('發生錯誤：{0}' -f $_) 'Error' }
  })
  $ui.OpenLogButton.Add_Click({
    try { Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\notepad.exe') -ArgumentList ('"' + $ui.Session.LogPath + '"') }
    catch { Set-HostSetupStatus $ui ('無法開啟紀錄：{0}' -f $_) 'Error' }
  })

  # 偵測與安裝都在背景 runspace 中執行；畫面每 100 毫秒從佇列取出事件。
  $queue = New-Object 'System.Collections.Concurrent.ConcurrentQueue[object]'
  $ui.Queue = $queue

  $timer = New-Object Windows.Threading.DispatcherTimer
  $timer.Interval = [TimeSpan]::FromMilliseconds(100)
  $timer.Add_Tick({
    try {
      $item = $null
      while ($queue.TryDequeue([ref]$item)) { Receive-HostSetupEvent $ui $item }
    } catch { Set-HostSetupStatus $ui ('發生錯誤：{0}' -f $_) 'Error' }
  })

  $window.Add_SourceInitialized({ Set-HostSetupDarkTitleBar $ui.Window })
  $window.Add_ContentRendered({
    if ($null -eq $ui.Started) {
      $ui.Started = $true
      Start-HostSetupWorker $ui $HostSetupDetectionJob @($HostSetupEngine.ToString(), $HostSetupSystem.ToString(), $queue)
      $timer.Start()
    }
  })
  $window.Add_Closed({
    $timer.Stop()
    # 安裝中關閉視窗：先要求略過，讓引擎結束目前的程序樹。
    if ($null -ne $ui.Session) { $ui.Session.Skip = $true }
    try { [void]$ui.Worker.BeginStop($null, $null) } catch { }
  })
  [void]$window.ShowDialog()
}

function Set-HostSetupStatus($Ui, [string]$Text, [string]$Color = 'Text') {
  $Ui.StatusText.Text = $Text
  $Ui.StatusText.Foreground = ConvertTo-HostSetupBrush $HostSetupColors[$Color]
}

function Receive-HostSetupEvent($Ui, $ProgressEvent) {
  switch ($ProgressEvent.type) {
    'detecting' { Set-HostSetupCardChecking $Ui.Cards[$ProgressEvent.tool] }
    'detected' { Set-HostSetupCardReadiness $Ui.Cards[$ProgressEvent.tool] $ProgressEvent }
    'detectionFinished' {
      $items = @($ProgressEvent.items)
      $Ui.Items = $items
      $Ui.Selection = New-HostSetupSelection -Items $items
      if (Test-HostSetupAllReady -Items $items) {
        Set-HostSetupStatus $Ui '全部已就緒。這台電腦已經可以使用 VansPod。' 'Ready'
        $Ui.InstallButton.Visibility = 'Collapsed'
        $Ui.CloseButton.Style = $Ui.Window.FindResource('PrimaryButton')
      } else {
        Set-HostSetupStatus $Ui '請勾選要安裝的項目，然後按「安裝」。已就緒的項目不會重新安裝。'
        foreach ($card in $Ui.Cards.Values) { $card.Choice.Visibility = 'Visible' }
      }
      Update-HostSetupChoices $Ui
    }
    'start' {
      $Ui.Current = (Get-HostSetupTool $ProgressEvent.tool).Label
      Set-HostSetupCardBadge $Ui.Cards[$ProgressEvent.tool] '準備中…' 'Accent'
      Set-HostSetupStatus $Ui (('正在安裝 {0}。每個項目最多 20 分鐘；可以按「略過這一項」。' -f $Ui.Current) + $Ui.Notice)
      $Ui.SkipButton.IsEnabled = $true
    }
    'downloading' {
      $text = if ($ProgressEvent.attempt -gt 1) { '下載中（第 {0} 次）…' -f $ProgressEvent.attempt } else { '下載中…' }
      Set-HostSetupCardBadge $Ui.Cards[$ProgressEvent.tool] $text 'Accent'
    }
    'downloadProgress' {
      if ($ProgressEvent.total -gt 0) {
        $percent = [Math]::Floor(100 * $ProgressEvent.received / $ProgressEvent.total)
        Set-HostSetupCardBadge $Ui.Cards[$ProgressEvent.tool] ('下載中 {0}%' -f $percent) 'Accent'
      }
    }
    # winget 的安裝進度；keep 的說明（改從官方網站下載的原因）一直留在畫面上，直到結果頁。
    'notice' {
      if ($ProgressEvent.keep) { $Ui.Notice = "`n" +$ProgressEvent.message }
      Set-HostSetupStatus $Ui ([string]$ProgressEvent.message)
    }
    'installing' { Set-HostSetupCardBadge $Ui.Cards[$ProgressEvent.tool] '安裝中…' 'Accent' }
    'verifying' { Set-HostSetupCardBadge $Ui.Cards[$ProgressEvent.tool] '驗證中…' 'Accent' }
    'result' { Set-HostSetupCardResult $Ui.Cards[$ProgressEvent.tool] $ProgressEvent }
    'installFinished' { Show-HostSetupResults $Ui @($ProgressEvent.results) }
    'failed' {
      $prefix = if ($Ui.Phase -eq 'install') { '安裝失敗' } else { '偵測失敗' }
      Set-HostSetupStatus $Ui ('{0}：{1}' -f $prefix, $ProgressEvent.message) 'Error'
      $Ui.SkipButton.Visibility = 'Collapsed'
      if ($null -ne $Ui.Session) { $Ui.OpenLogButton.Visibility = 'Visible' }
    }
  }
}

function Set-HostSetupCardBadge($Card, [string]$Text, [string]$Color) {
  $Card.BadgeText.Text = $Text
  $Card.BadgeText.Foreground = ConvertTo-HostSetupBrush $HostSetupColors[$Color]
  $Card.Badge.BorderBrush = ConvertTo-HostSetupBrush $HostSetupColors[$Color]
}

$HostSetupResultBadges = @{
  succeeded = @{ Text = '成功'; Color = 'Ready' }
  failed = @{ Text = '失敗'; Color = 'Error' }
  ready = @{ Text = '已就緒'; Color = 'Ready' }
  notChosen = @{ Text = '未安裝'; Color = 'Muted' }
}

# 一個項目的結果：成功顯示版本；失敗顯示原因；已就緒顯示版本。
function Set-HostSetupCardResult($Card, $Result) {
  $badge = $HostSetupResultBadges[[string]$Result.outcome]
  Set-HostSetupCardBadge $Card $badge.Text $badge.Color
  if ($Result.outcome -eq 'failed') {
    $Card.Detail.Text = [string]$Result.reason
    $Card.Detail.Foreground = ConvertTo-HostSetupBrush $HostSetupColors.Error
  } elseif ($Result.outcome -ne 'notChosen') {
    $Card.Detail.Text = [string]$Result.version
    $Card.Detail.Foreground = ConvertTo-HostSetupBrush $HostSetupColors.Muted
  }
}

# 結果頁：每個項目的結果、「開啟紀錄」、提醒重新開啟終端機。
function Show-HostSetupResults($Ui, $Results) {
  $Ui.Phase = 'results'
  foreach ($result in $Results) {
    $card = $Ui.Cards[$result.tool]
    $card.Choice.Visibility = 'Collapsed'
    Set-HostSetupCardResult $card $result
  }
  $failed = @($Results | Where-Object { $_.outcome -eq 'failed' }).Count
  $restart = '請關閉已開著的終端機（PowerShell、命令提示字元、VS Code），再重新開啟，新的工具才找得到。'
  if ($failed -gt 0) {
    Set-HostSetupStatus $Ui (('安裝結束，有 {0} 個項目失敗，原因寫在項目下方，詳細內容請按「開啟紀錄」。{1}' -f $failed, $restart) + $Ui.Notice) 'Repair'
  } else {
    Set-HostSetupStatus $Ui (('安裝完成。{0}' -f $restart) + $Ui.Notice) 'Ready'
  }
  $Ui.SkipButton.Visibility = 'Collapsed'
  $Ui.OpenLogButton.Visibility = 'Visible'
  $Ui.CloseButton.Style = $Ui.Window.FindResource('PrimaryButton')
}

# 依引擎的勾選清單更新每個勾選框，與「安裝」按鈕。
function Update-HostSetupChoices($Ui) {
  foreach ($choice in @($Ui.Selection)) {
    $box = $Ui.Cards[$choice.tool].Choice
    $box.IsChecked = [bool]$choice.checked
    $box.IsEnabled = [bool]$choice.enabled
    $box.ToolTip = if ($choice.readiness -eq 'ready') { '已就緒，不會重新安裝' } elseif ($choice.enabled) { $null } else { '需要先勾選 Node.js' }
  }
  $Ui.InstallButton.IsEnabled = @(Get-HostSetupChosenTools -Selection $Ui.Selection).Count -gt 0
}

# VansPod logo（media/brand-logo.png，base64）。
$HostSetupLogoBase64 = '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'

# -Mode view 只定義畫面的函式，不開視窗（測試用）。
# 視窗關閉後一定結束程序。Windows PowerShell 5.1 中，背景 runspace 卡在同步呼叫（例如下載或 Add-AppxPackage）時，
# 程序不會自己結束；提權程序要看到主畫面的程序結束，才會在目前的項目後停止。
if ($Mode -ne 'view') { Show-HostSetupWindow; [Environment]::Exit(0) }
