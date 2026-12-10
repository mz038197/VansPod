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
export type FakeCheck = { command: string; args: string[]; stdout?: string; exitCode?: number | null; notFound?: boolean; timedOut?: boolean };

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
. ([ScriptBlock]::Create($text.Substring($marker.Index + $marker.Length))) -Mode test
$data = [IO.File]::ReadAllText($env:HOSTSETUP_TEST_DATA, $utf8) | ConvertFrom-Json

# 假 system：指令與參數相同就回傳該筆結果，沒有列出的指令就是找不到。每次呼叫都記在 Calls。
function New-FakeSystem($Checks) {
  $replies = @{}
  foreach ($check in @($Checks)) { $replies[((@($check.command) + @($check.args)) -join ' ')] = $check }
  $calls = New-Object System.Collections.ArrayList
  $run = {
    param([string]$Command, [string[]]$Arguments, [int]$TimeoutMs)
    [void]$calls.Add([ordered]@{ command = $Command; args = @($Arguments); timeoutMs = $TimeoutMs })
    $reply = $replies[((@($Command) + @($Arguments)) -join ' ')]
    if ($null -eq $reply) { return @{ ExitCode = $null; Output = ''; NotFound = $true; TimedOut = $false } }
    $exitCode = 0
    if ($reply.PSObject.Properties['exitCode']) { $exitCode = $reply.exitCode }
    @{ ExitCode = $exitCode; Output = [string]$reply.stdout; NotFound = [bool]$reply.notFound; TimedOut = [bool]$reply.timedOut }
  }.GetNewClosure()
  @{ Run = $run; Calls = $calls }
}

$result = & ([ScriptBlock]::Create($env:HOSTSETUP_TEST_SCRIPT))
ConvertTo-Json -InputObject $result -Depth 12 -Compress
`;

/**
 * 在測試模式載入引擎，執行 script（PowerShell），回傳它最後輸出的值。
 * script 可以用 $data（data 的 JSON）與 New-FakeSystem。cmd 可以換成別的 .cmd 檔。
 */
export function runEngine<T = unknown>(script: string, data: unknown = {}, cmd = HOST_SETUP_CMD): Promise<T> {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "host setup 學生 O'Neil! "));
  const dataFile = path.join(folder, "data.json");
  fs.writeFileSync(dataFile, JSON.stringify(data), "utf8");
  // PowerShell 7 的 PSModulePath 會讓 5.1 載入不了自己的模組。
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "PSMODULEPATH"));
  Object.assign(env, { HOSTSETUP_TEST_CMD: cmd, HOSTSETUP_TEST_DATA: dataFile, HOSTSETUP_TEST_SCRIPT: script });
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
