import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Seam B（ADR-0018）：node 啟動 Windows PowerShell 5.1，在測試模式只載入 Host Setup 的引擎，
 * 注入假的 system，再以 JSON 取回結果。這個檔案沒有 .test，不會被當成測試執行。
 */
export const HOST_SETUP_CMD = path.join(__dirname, "..", "..", "installer", "vanspod-host-setup.cmd");
export const POWERSHELL = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

/** 引擎測試只在 Windows 執行（node:test 的 skip 選項）。 */
export const windowsOnly = { skip: process.platform !== "win32" };

/** 一個假指令的結果：與共用就緒測試案例的 checks 相同的形狀。 */
export type FakeCheck = { command: string; args?: string[]; stdout?: string; exitCode?: number | null; notFound?: boolean; timedOut?: boolean; skipped?: boolean };

// 載入器：讀 .cmd、切出標記之後的 PowerShell、以測試模式 dot-source（只定義引擎的函式，不開視窗）。
// 然後定義測試用的 New-FakeSystem，執行測試的程式片段，把結果轉成 JSON。
const LOADER = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$utf8 = New-Object Text.UTF8Encoding($false)
$text = [IO.File]::ReadAllText($env:HOSTSETUP_TEST_CMD, $utf8)
$marker = [regex]::Match($text, '(?m)^#==POWERSHELL==\r?$')
if (-not $marker.Success) { throw 'marker not found' }
. ([ScriptBlock]::Create($text.Substring($marker.Index + $marker.Length))) -Mode $env:HOSTSETUP_TEST_MODE
$data = [IO.File]::ReadAllText($env:HOSTSETUP_TEST_DATA, $utf8) | ConvertFrom-Json

# 假 system：指令與參數相同就回傳該筆結果；沒有完全相同的，再用指令的檔名（不含資料夾）加參數比對，
# 最後只比對指令的檔名。同一個指令列了好幾筆時依序回傳，最後一筆一直重複。沒有列出的指令就是找不到。
# $Options（可省略）：downloads（依序回傳的下載結果，用完以後都成功）、signature、architecture、
# elevation（見 StartElevated）、commandPaths（FindCommand 的回答，例如 @{ node = 'C:\nvm4w\nodejs\node.exe' }；
# 陣列時依序回答，最後一個一直重複；$null 是找不到）、signatures（依檔名的簽章，沒列的用 signature）、
# windowsBuild（預設 26100）、json（FetchJson 依網址的回答：value，或 status，或 error）、appx（fail 時 AddAppx 失敗）。
# userPath：ReadUserPath 回答的使用者 PATH 原始值（WriteUserPath 會改它，並記在 Calls）。
# mainProcess：ProcessExists 依序的回答（主畫面是否還在），最後一個一直重複；預設一直是 $true。
# 每次呼叫都記在 Calls（op 是操作名稱）；AppendText 寫的內容在 Files。
function New-FakeSystem($Checks, $Options = $null) {
  $replies = @{}
  foreach ($check in @($Checks)) {
    if ($null -eq $check) { continue }
    $key = (@($check.command) + @($check.args | Where-Object { $null -ne $_ })) -join ' '
    if (-not $replies.ContainsKey($key)) { $replies[$key] = New-Object System.Collections.ArrayList }
    [void]$replies[$key].Add($check)
  }
  $calls = New-Object System.Collections.ArrayList
  $files = @{}
  $downloads = New-Object System.Collections.ArrayList
  if ($null -ne $Options -and $null -ne $Options.downloads) { foreach ($item in @($Options.downloads)) { [void]$downloads.Add($item) } }
  $signature = @{ Status = 'Valid'; Subject = 'CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US' }
  if ($null -ne $Options -and $null -ne $Options.signature) { $signature = @{ Status = $Options.signature.status; Subject = $Options.signature.subject } }
  $architecture = 'AMD64'
  if ($null -ne $Options -and $Options.architecture) { $architecture = $Options.architecture }
  $elevation = $null
  if ($null -ne $Options -and $Options.elevation) { $elevation = $Options.elevation }
  $commandPaths = $null
  if ($null -ne $Options) { $commandPaths = $Options.commandPaths }
  $asked = @{}
  $signatures = $null
  if ($null -ne $Options) { $signatures = $Options.signatures }
  $windowsBuild = 26100
  if ($null -ne $Options -and $Options.windowsBuild) { $windowsBuild = $Options.windowsBuild }
  $json = $null
  if ($null -ne $Options) { $json = $Options.json }
  $appx = $null
  if ($null -ne $Options) { $appx = $Options.appx }
  $userPath = @{ Value = 'C:\Users\學生 O''Neil\AppData\Local\Microsoft\WindowsApps' }
  if ($null -ne $Options -and $null -ne $Options.userPath) { $userPath.Value = [string]$Options.userPath }
  $mainProcess = @($true)
  if ($null -ne $Options -and $null -ne $Options.mainProcess) { $mainProcess = @($Options.mainProcess) }
  $elevated = @{ Path = $null; Lines = (New-Object System.Collections.ArrayList); Shown = 0; Pending = $null; Run = $null }
  $now = [datetime]'2026-12-10T09:30:00'
  $tempFolder = 'C:\Users\學生 O''Neil\AppData\Local\Temp'
  $take = {
    param([string]$Key)
    $list = $replies[$Key]
    if ($null -eq $list) { return $null }
    $reply = $list[0]
    if ($list.Count -gt 1) { $list.RemoveAt(0) }
    $reply
  }.GetNewClosure()
  $run = {
    param([string]$Command, [string[]]$Arguments, [int]$TimeoutMs, $Control = $null)
    [void]$calls.Add([ordered]@{ op = 'Run'; command = $Command; args = @($Arguments); timeoutMs = $TimeoutMs })
    $leaf = Split-Path $Command -Leaf
    $reply = & $take ((@($Command) + @($Arguments)) -join ' ')
    if ($null -eq $reply) { $reply = & $take ((@($leaf) + @($Arguments)) -join ' ') }
    if ($null -eq $reply) { $reply = & $take $leaf }
    if ($null -eq $reply) { return @{ ExitCode = $null; Output = ''; NotFound = $true; TimedOut = $false; Skipped = $false } }
    $exitCode = 0
    if ($reply.PSObject.Properties['exitCode']) { $exitCode = $reply.exitCode }
    @{ ExitCode = $exitCode; Output = [string]$reply.stdout; NotFound = [bool]$reply.notFound; TimedOut = [bool]$reply.timedOut; Skipped = [bool]$reply.skipped }
  }.GetNewClosure()
  $download = {
    param([string]$Url, [string]$Destination, [int]$TimeoutMs, $Control, $OnProgress)
    [void]$calls.Add([ordered]@{ op = 'Download'; url = $Url; destination = $Destination; timeoutMs = $TimeoutMs })
    $outcome = $null
    if ($downloads.Count -gt 0) { $outcome = $downloads[0]; $downloads.RemoveAt(0) }
    if ($null -eq $outcome -or $outcome.ok) {
      if ($null -ne $OnProgress) { & $OnProgress 512 1024; & $OnProgress 1024 1024 }
      return @{ Ok = $true; Status = $null; Error = $null; TimedOut = $false; Skipped = $false }
    }
    @{ Ok = $false; Status = $outcome.status; Error = [string]$outcome.error; TimedOut = [bool]$outcome.timedOut; Skipped = [bool]$outcome.skipped }
  }.GetNewClosure()
  $system = @{
    Run = $run
    Download = $download
    Signature = {
      param([string]$Path)
      [void]$calls.Add([ordered]@{ op = 'Signature'; path = $Path })
      $leaf = Split-Path $Path -Leaf
      if ($null -ne $signatures -and $signatures.PSObject.Properties[$leaf]) { return @{ Status = $signatures.$leaf.status; Subject = $signatures.$leaf.subject } }
      $signature
    }.GetNewClosure()
    WindowsBuild = { $windowsBuild }.GetNewClosure()
    FetchJson = {
      param([string]$Url)
      [void]$calls.Add([ordered]@{ op = 'FetchJson'; url = $Url })
      if ($null -eq $json -or -not $json.PSObject.Properties[$Url]) { return @{ Ok = $false; Status = $null; Error = '假的網路：沒有這個網址'; Value = $null } }
      $reply = $json.$Url
      if ($reply.PSObject.Properties['value']) { return @{ Ok = $true; Status = $null; Error = $null; Value = $reply.value } }
      @{ Ok = $false; Status = $reply.status; Error = [string]$reply.error; Value = $null }
    }.GetNewClosure()
    # 相依套件的 zip：每個架構一個資料夾，與 winget-cli 的 DesktopAppInstaller_Dependencies.zip 相同。
    ExpandArchive = {
      param([string]$Path, [string]$Destination)
      [void]$calls.Add([ordered]@{ op = 'ExpandArchive'; path = $Path; destination = $Destination })
      foreach ($folder in 'x64', 'arm64', 'x86') {
        foreach ($name in 'Microsoft.VCLibs.140.00_14.0.33519.0_{0}.appx', 'Microsoft.VCLibs.140.00.UWPDesktop_14.0.33728.0_{0}.appx', 'Microsoft.WindowsAppRuntime.1.8_8000.616.304.0_{0}.appx') {
          Join-Path (Join-Path $Destination $folder) ($name -f $folder)
        }
      }
    }.GetNewClosure()
    AddAppx = {
      param([string]$Path, [string[]]$Dependencies)
      [void]$calls.Add([ordered]@{ op = 'AddAppx'; path = $Path; dependencies = @($Dependencies) })
      if ($appx -eq 'fail') { return @{ Ok = $false; Error = '部署失敗，HRESULT: 0x80073CF3' } }
      @{ Ok = $true; Error = $null }
    }.GetNewClosure()
    RemoveFile = { param([string]$Path) [void]$calls.Add([ordered]@{ op = 'RemoveFile'; path = $Path }) }.GetNewClosure()
    Architecture = { $architecture }.GetNewClosure()
    Now = { $now }.GetNewClosure()
    TempFolder = { $tempFolder }.GetNewClosure()
    AppendText = { param([string]$Path, [string]$Text) $files[$Path] = [string]$files[$Path] + $Text }.GetNewClosure()
    Sleep = { param([int]$Milliseconds) [void]$calls.Add([ordered]@{ op = 'Sleep'; ms = $Milliseconds }) }.GetNewClosure()
    ElevatedExited = { param($Handle) & $elevated.Run; $elevated.Shown -ge $elevated.Lines.Count }.GetNewClosure()
    ProcessExists = {
      param([int]$Id)
      [void]$calls.Add([ordered]@{ op = 'ProcessExists'; id = $Id })
      $index = [int]$asked['(mainProcess)']
      $asked['(mainProcess)'] = $index + 1
      [bool]$mainProcess[[Math]::Min($index, $mainProcess.Count - 1)]
    }.GetNewClosure()
    ReadText = {
      param([string]$Path)
      if ($Path -ne $elevated.Path) { return [string]$files[$Path] }
      & $elevated.Run
      if ($elevated.Shown -lt $elevated.Lines.Count) { $elevated.Shown++ }
      (@($elevated.Lines | Select-Object -First $elevated.Shown) | ForEach-Object { $_ + [char]10 }) -join ''
    }.GetNewClosure()
    WriteText = { param([string]$Path, [string]$Text) [void]$calls.Add([ordered]@{ op = 'WriteText'; path = $Path; text = $Text }); $files[$Path] = $Text }.GetNewClosure()
    RefreshPath = { [void]$calls.Add([ordered]@{ op = 'RefreshPath' }) }.GetNewClosure()
    ReadUserPath = { $userPath.Value }.GetNewClosure()
    WriteUserPath = { param([string]$Value) [void]$calls.Add([ordered]@{ op = 'WriteUserPath'; value = $Value }); $userPath.Value = $Value }.GetNewClosure()
    FindCommand = {
      param([string]$Name)
      [void]$calls.Add([ordered]@{ op = 'FindCommand'; name = $Name })
      if ($null -ne $commandPaths -and $commandPaths.PSObject.Properties[$Name]) {
        $answers = @($commandPaths.$Name)
        $index = [int]$asked[$Name]
        $asked[$Name] = $index + 1
        return $answers[[Math]::Min($index, $answers.Count - 1)]
      }
      'C:\Program Files\{0}\{0}.exe' -f $Name
    }.GetNewClosure()
    Calls = $calls
    Files = $files
  }
  # 提權程序：記下要求。elevation 為 refused（拒絕 UAC）、error（無法啟動）、crash（啟動後沒寫結果就結束）；
  # 沒設定時在同一個程序中以這個假 system 執行提權程序的引擎：主畫面第一次讀狀態檔或問它是否結束時才執行，
  # 那時主畫面已準備好 winget。主畫面每讀一次狀態檔，多看到一行，好像提權程序一行一行寫入；
  # 全部讀完後 ElevatedExited 才是 $true。
  $elevated.Run = {
    if ($null -eq $elevated.Pending) { return }
    $request = $elevated.Pending
    $elevated.Pending = $null
    Invoke-HostSetupElevatedInstall -System $system -Request $request
    foreach ($line in @(([string]$files[$request.StatePath]) -split [char]10 | Where-Object { $_ })) { [void]$elevated.Lines.Add($line) }
    $files.Remove($request.StatePath)
  }.GetNewClosure()
  $system.StartElevated = {
    param($Request)
    [void]$calls.Add([ordered]@{ op = 'StartElevated'; tools = @($Request.Tools); statePath = $Request.StatePath; skipPath = $Request.SkipPath; wingetPath = $Request.WingetPath; logPath = $Request.LogPath; downloadFolder = $Request.DownloadFolder; mainProcessId = $Request.MainProcessId })
    if ($elevation -eq 'refused') { return @{ Started = $false; Refused = $true; Error = $null; Handle = $null } }
    if ($elevation -eq 'error') { return @{ Started = $false; Refused = $false; Error = '找不到 powershell.exe'; Handle = $null } }
    $elevated.Path = $Request.StatePath
    if ($elevation -ne 'crash') { $elevated.Pending = $Request }
    @{ Started = $true; Refused = $false; Error = $null; Handle = 'fake' }
  }.GetNewClosure()
  $system
}

$result = & ([ScriptBlock]::Create($env:HOSTSETUP_TEST_SCRIPT))
ConvertTo-Json -InputObject $result -Depth 12 -Compress
`;

/**
 * 在測試模式載入引擎，執行 script（PowerShell），回傳它最後輸出的值。
 * script 可以用 $data（data 的 JSON）與 New-FakeSystem。cmd 可以換成別的 .cmd 檔。
 * mode 為 view 時也定義畫面的函式（不開視窗），可以測試畫面依事件顯示的內容。
 */
export function runEngine<T = unknown>(script: string, data: unknown = {}, cmd = HOST_SETUP_CMD, mode: "test" | "view" = "test"): Promise<T> {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "host setup 學生 O'Neil! "));
  const dataFile = path.join(folder, "data.json");
  fs.writeFileSync(dataFile, JSON.stringify(data), "utf8");
  // PowerShell 7 的 PSModulePath 會讓 5.1 載入不了自己的模組。
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "PSMODULEPATH"));
  Object.assign(env, { HOSTSETUP_TEST_CMD: cmd, HOSTSETUP_TEST_DATA: dataFile, HOSTSETUP_TEST_SCRIPT: script, HOSTSETUP_TEST_MODE: mode });
  return new Promise((resolve, reject) => {
    execFile(POWERSHELL, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", LOADER],
      { encoding: "utf8", env, timeout: 120_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        fs.rmSync(folder, { recursive: true, force: true });
        if (error) return reject(new Error(`${error.message}\n${stderr}`));
        try {
          resolve(JSON.parse(stdout) as T);
        } catch {
          reject(new Error(`引擎的輸出不是 JSON：${stdout}\n${stderr}`));
        }
      });
  });
}
