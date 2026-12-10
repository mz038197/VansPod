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
#   $HostSetupEngine  引擎：就緒判定、勾選規則（以後加上安裝計畫與安裝流程）。
#                     引擎只透過注入的 system 物件接觸外部，不碰 WPF，可以在背景 runspace 中執行。
#   $HostSetupSystem  真的 system 物件：執行指令（以後加上下載、簽章、PATH、提權等操作）。
#   畫面              WPF 視窗，只呼叫引擎，並顯示引擎回報的事件。
# -Mode test 只載入引擎與 system 的定義，不開視窗（Seam B：src/test/hostSetup.test.ts）。
param([string]$Mode = 'ui')

$HostSetupEngine = {
  # VansPod package.json 的 engines.node 最低主版本號。測試會比對兩邊的值。
  $HostSetupNodeMinimum = 24
  $HostSetupCheckTimeoutMs = 15000
  $HostSetupNodeLtsReason = '需要 Node.js LTS，且 npm 必須可正常執行'

  # 七個項目，依安裝順序排列（ADR-0018）。Scope：machine 由提權的安裝程序安裝，user 由主畫面安裝。
  # Pattern 與 src/windowsEnvironment.ts 的 VERSION_CHECK 相同；[regex]::IsMatch 區分大小寫，與 JS 相同。
  $HostSetupTools = @(
    @{ Id = 'git'; Label = 'Git'; Command = 'git'; Pattern = '^git version \d+\.\d+'; Scope = 'machine' }
    @{ Id = 'node'; Label = 'Node.js'; Command = 'node'; Pattern = '^v\d+\.\d+\.\d+$'; Scope = 'machine' }
    @{ Id = 'pwsh'; Label = 'PowerShell 7'; Command = 'pwsh'; Pattern = '^PowerShell 7\.\d+\.\d+'; Scope = 'machine' }
    @{ Id = 'gh'; Label = 'GitHub CLI'; Command = 'gh'; Pattern = '^gh version \d+\.\d+\.\d+'; Scope = 'machine' }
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
  #   detecting / detected（偵測）；以後的安裝流程用 start、downloadProgress、installing、verifying、result。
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
}

# 真的 system 物件。引擎只透過它接觸外部；測試注入假的 system。
# 每個操作是一個 script block，呼叫方式為 & $System.<操作> <參數>：
#   Run(Command, Arguments, TimeoutMs) -> @{ ExitCode; Output; NotFound; TimedOut }
#     Output 是 stdout 加 stderr（UTF-8）。找不到指令時 NotFound；逾時時結束程序樹，TimedOut，ExitCode 為 $null。
# 以後的 ticket 在這裡加上：下載檔案、檢查簽章、讀寫 PATH、啟動提權程序、Windows 版本與 CPU 架構、目前時間。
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

  function Invoke-HostSetupProcess([string]$Command, [string[]]$Arguments, [int]$TimeoutMs) {
    Update-HostSetupProcessPath
    $found = Get-Command $Command -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $found) { return @{ ExitCode = $null; Output = ''; NotFound = $true; TimedOut = $false } }
    $info = New-Object Diagnostics.ProcessStartInfo
    if ($found.Source -match '\.(cmd|bat)$') {
      # .cmd／.bat 只能交給 cmd.exe；/v:off 讓路徑中的驚嘆號保持原樣。
      $info.FileName = Join-Path $env:SystemRoot 'System32\cmd.exe'
      $inner = @('"' + $found.Source + '"') + @($Arguments | ForEach-Object { ConvertTo-HostSetupCmdArgument $_ })
      $info.Arguments = '/d /v:off /s /c "' + ($inner -join ' ') + '"'
    } else {
      $info.FileName = $found.Source
      $info.Arguments = (@($Arguments | ForEach-Object { ConvertTo-HostSetupArgument $_ })) -join ' '
    }
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8
    $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    $info.WorkingDirectory = $env:USERPROFILE
    try { $process = [Diagnostics.Process]::Start($info) } catch { return @{ ExitCode = $null; Output = ''; NotFound = $true; TimedOut = $false } }
    # 兩個串流都非同步讀取，避免管線塞滿時互相等待。
    $stdout = $process.StandardOutput.ReadToEndAsync()
    $stderr = $process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit($TimeoutMs)) {
      # 逾時：結束整個程序樹。
      & (Join-Path $env:SystemRoot 'System32\taskkill.exe') /PID $process.Id /T /F 2>&1 | Out-Null
      [void]$process.WaitForExit(5000)
      return @{ ExitCode = $null; Output = ''; NotFound = $false; TimedOut = $true }
    }
    $process.WaitForExit()
    @{ ExitCode = $process.ExitCode; Output = $stdout.Result + $stderr.Result; NotFound = $false; TimedOut = $false }
  }

  function New-HostSetupSystem {
    @{
      Run = { param([string]$Command, [string[]]$Arguments, [int]$TimeoutMs) Invoke-HostSetupProcess $Command $Arguments $TimeoutMs }
    }
  }
}

. $HostSetupEngine
. $HostSetupSystem
if ($Mode -eq 'test') { return }
