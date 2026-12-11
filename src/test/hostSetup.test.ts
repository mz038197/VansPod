import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs, { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { minimumNodeMajor } from "../windowsEnvironment";
import { type FakeCheck, HOST_SETUP_CMD, runEngine, windowsOnly } from "./hostSetupEngine";
import { loadReadinessCases, loadWingetCases, type ReadinessState, type Tool, type WingetCase } from "./readinessCases";

type Readiness = { readiness: ReadinessState; version?: string | null; reason?: string | null };

describe("Host Setup Environment Tool Readiness (Seam B)", () => {
  const cases = loadReadinessCases();

  it("gives the expected state for every shared readiness case", windowsOnly, async () => {
    // 一個 powershell.exe 跑全部案例：每個程序啟動要 0.5 到 1 秒。
    const results = await runEngine<Readiness[]>(String.raw`
      @($data.cases | ForEach-Object { Get-HostSetupReadiness -System (New-FakeSystem $_.checks) -Tool $_.tool })
    `, { cases });
    assert.equal(results.length, cases.length);
    cases.forEach((item, index) => {
      const result = results[index];
      const label = `${item.tool}: ${item.name}`;
      assert.equal(result.readiness, item.expected.state, label);
      if (item.expected.version !== undefined) assert.equal(result.version, item.expected.version, label);
      if (item.expected.reasonKeyword !== undefined) {
        assert.ok((result.reason ?? "").includes(item.expected.reasonKeyword), `${label}：reason「${result.reason}」應包含「${item.expected.reasonKeyword}」`);
      }
    });
  });

  it("requires the same minimum Node.js version as VansPod engines.node", windowsOnly, async () => {
    const engines = (JSON.parse(readFileSync(path.join(__dirname, "../../package.json"), "utf8")) as { engines: { node: string } }).engines.node;
    const minimum = await runEngine<number>("$HostSetupNodeMinimum");
    assert.equal(minimum, minimumNodeMajor(engines));
  });

  it("gives every check 15 seconds", windowsOnly, async () => {
    const node24 = cases.find((item) => item.tool === "node" && item.expected.state === "ready")!;
    const calls = await runEngine<{ command: string; args: string[]; timeoutMs: number }[]>(String.raw`
      $system = New-FakeSystem $data.checks
      [void](Get-HostSetupReadiness -System $system -Tool node)
      [void](Get-HostSetupReadiness -System $system -Tool vanspod)
      @($system.Calls)
    `, node24);
    assert.deepEqual(calls.map((call) => [call.command, ...call.args].join(" ")),
      ["node --version", "node -p Boolean(process.release.lts)", "npm --version", "npm ls -g vanspod"]);
    assert.ok(calls.every((call) => call.timeoutMs === 15_000));
  });
});

type Item = { tool: Tool; label: string; scope: "machine" | "user" } & Readiness;
type ProgressEvent = { type: string; tool?: Tool; readiness?: string };

describe("Host Setup detection (Seam B)", () => {
  it("checks the seven items in the install order and reports each one", windowsOnly, async () => {
    const result = await runEngine<{ items: Item[]; events: ProgressEvent[] }>(String.raw`
      $events = New-Object System.Collections.ArrayList
      $items = Invoke-HostSetupDetection -System (New-FakeSystem $data.checks) -Report { param($e) [void]$events.Add($e) }
      @{ items = @($items); events = @($events) }
    `, { checks: [{ command: "git", args: ["--version"], stdout: "git version 2.47.0.windows.1\n" }] });
    assert.deepEqual(result.items.map((item) => item.tool), ["git", "node", "pwsh", "gh", "vscode", "uv", "vanspod"]);
    assert.deepEqual(result.items.map((item) => item.label), ["Git", "Node.js", "PowerShell 7", "GitHub CLI", "VS Code", "uv", "VansPod（npm）"]);
    assert.deepEqual(result.items.map((item) => item.scope), ["machine", "machine", "machine", "machine", "user", "user", "user"]);
    assert.deepEqual(result.items.map((item) => item.readiness), ["ready", "missing", "missing", "missing", "missing", "missing", "missing"]);
    assert.equal(result.items[0].version, "git version 2.47.0.windows.1");
    assert.deepEqual(result.events.slice(0, 2), [{ type: "detecting", tool: "git" }, { type: "detected", tool: "git", readiness: "ready", version: "git version 2.47.0.windows.1", reason: null }]);
    assert.equal(result.events.filter((event) => event.type === "detected").length, 7);
  });
});

type Choice = { tool: Tool; readiness: Readiness["readiness"]; checked: boolean; enabled: boolean };

/** 七個項目的偵測結果：沒列出的項目已就緒。 */
function detected(states: Partial<Record<Tool, Readiness["readiness"]>>): { tool: Tool; readiness: Readiness["readiness"] }[] {
  const tools: Tool[] = ["git", "node", "pwsh", "gh", "vscode", "uv", "vanspod"];
  return tools.map((tool) => ({ tool, readiness: states[tool] ?? "ready" }));
}

/** 建立勾選清單，依序套用 clicks（項目與勾選值），回傳最後的清單與要安裝的項目。 */
function choose(items: ReturnType<typeof detected>, clicks: [Tool, boolean][] = []) {
  return runEngine<{ choices: Choice[]; chosen: Tool[]; allReady: boolean }>(String.raw`
    $selection = New-HostSetupSelection -Items $data.items
    foreach ($click in @($data.clicks)) { $selection = Set-HostSetupChoice -Selection $selection -Tool $click[0] -Checked $click[1] }
    @{ choices = @($selection); chosen = @(Get-HostSetupChosenTools -Selection $selection); allReady = (Test-HostSetupAllReady -Items $data.items) }
  `, { items, clicks });
}

function byTool(choices: Choice[]): Record<string, Pick<Choice, "checked" | "enabled">> {
  return Object.fromEntries(choices.map((choice) => [choice.tool, { checked: choice.checked, enabled: choice.enabled }]));
}

describe("Host Setup checklist rules (Seam B)", () => {
  it("locks a ready item as checked and checks a missing or broken item by default", windowsOnly, async () => {
    const { choices, chosen, allReady } = await choose(detected({ node: "needsRepair", uv: "missing" }));
    assert.deepEqual(byTool(choices).git, { checked: true, enabled: false });
    assert.deepEqual(byTool(choices).node, { checked: true, enabled: true });
    assert.deepEqual(byTool(choices).uv, { checked: true, enabled: true });
    assert.deepEqual(chosen, ["node", "uv"]);
    assert.equal(allReady, false);
  });

  it("does not let the user uncheck a ready item", windowsOnly, async () => {
    const { choices, chosen } = await choose(detected({ uv: "missing" }), [["git", false]]);
    assert.deepEqual(byTool(choices).git, { checked: true, enabled: false });
    assert.deepEqual(chosen, ["uv"]);
  });

  it("unchecks and locks VansPod when the user unchecks a Node.js that is not ready", windowsOnly, async () => {
    const { choices, chosen } = await choose(detected({ node: "missing", vanspod: "missing" }), [["node", false]]);
    assert.deepEqual(byTool(choices).node, { checked: false, enabled: true });
    assert.deepEqual(byTool(choices).vanspod, { checked: false, enabled: false });
    assert.deepEqual(chosen, []);
  });

  it("does not let the user check VansPod while Node.js is not ready and not checked", windowsOnly, async () => {
    const { choices } = await choose(detected({ node: "needsRepair", vanspod: "missing" }), [["node", false], ["vanspod", true]]);
    assert.deepEqual(byTool(choices).vanspod, { checked: false, enabled: false });
  });

  it("lets the user check VansPod again after Node.js is checked again", windowsOnly, async () => {
    const { choices, chosen } = await choose(detected({ node: "missing", vanspod: "missing" }), [["node", false], ["node", true], ["vanspod", true]]);
    assert.deepEqual(byTool(choices).vanspod, { checked: true, enabled: true });
    assert.deepEqual(chosen, ["node", "vanspod"]);
  });

  it("lets the user choose VansPod when Node.js is ready", windowsOnly, async () => {
    const { choices, chosen } = await choose(detected({ vanspod: "missing" }), [["vanspod", false]]);
    assert.deepEqual(byTool(choices).vanspod, { checked: false, enabled: true });
    assert.deepEqual(chosen, []);
  });

  it("knows when all seven items are ready", windowsOnly, async () => {
    const { chosen, allReady } = await choose(detected({}));
    assert.equal(allReady, true);
    assert.deepEqual(chosen, []);
  });
});

type RunResult = { ExitCode: number | null; Output: string; NotFound: boolean; TimedOut: boolean; Skipped?: boolean };

describe("Host Setup system object (Seam B)", () => {
  it("runs a command, keeps the exit code and the UTF-8 output, and passes arguments with spaces and quotes", windowsOnly, async () => {
    const result = await runEngine<RunResult>(String.raw`
      $system = New-HostSetupSystem
      & $system.Run 'node' @('-e', 'console.log(process.argv[1] + " 中文"); process.exit(3)', 'a b "c" \d\') 15000
    `);
    assert.equal(result.ExitCode, 3);
    assert.equal(result.Output.trim(), String.raw`a b "c" \d\ 中文`);
    assert.equal(result.NotFound, false);
    assert.equal(result.TimedOut, false);
  });

  it("runs a .cmd tool such as npm", windowsOnly, async () => {
    const result = await runEngine<RunResult>(String.raw`
      $system = New-HostSetupSystem
      & $system.Run 'npm' @('--version') 60000
    `);
    assert.equal(result.ExitCode, 0);
    assert.match(result.Output.trim(), /^\d+\.\d+\.\d+$/);
  });

  it("reports a command that is not on PATH as not found", windowsOnly, async () => {
    const result = await runEngine<RunResult>(String.raw`
      $system = New-HostSetupSystem
      & $system.Run 'hostsetup-no-such-tool' @('--version') 15000
    `);
    assert.equal(result.NotFound, true);
  });

  it("stops a command that runs longer than the timeout", windowsOnly, async () => {
    const started = Date.now();
    const result = await runEngine<RunResult>(String.raw`
      $system = New-HostSetupSystem
      & $system.Run 'node' @('-e', 'setTimeout(() => {}, 30000)') 1000
    `);
    assert.equal(result.TimedOut, true);
    assert.ok(Date.now() - started < 15_000);
  });

  it("stops the process tree of a command when the user skips the item, and still stops it on a timeout", windowsOnly, async () => {
    const started = Date.now();
    const result = await runEngine<{ skipped: RunResult; timedOut: RunResult }>(String.raw`
      $system = New-HostSetupSystem
      $skip = [hashtable]::Synchronized(@{ Skip = $true })
      $wait = [hashtable]::Synchronized(@{ Skip = $false })
      @{
        skipped = (& $system.Run 'node' @('-e', 'setTimeout(() => {}, 30000)') 60000 $skip)
        timedOut = (& $system.Run 'node' @('-e', 'setTimeout(() => {}, 30000)') 1000 $wait)
      }
    `);
    assert.equal(result.skipped.Skipped, true);
    assert.equal(result.skipped.TimedOut, false);
    assert.equal(result.timedOut.TimedOut, true);
    assert.equal(result.timedOut.Skipped, false);
    assert.ok(Date.now() - started < 20_000);
  });

  it("stops the process tree in the elevated process when the skip file names the current item, and only then", windowsOnly, async () => {
    const started = Date.now();
    const result = await runEngine<{ other: RunResult; skipped: RunResult }>(String.raw`
      $system = New-HostSetupSystem
      $skipPath = Join-Path (Split-Path $env:HOSTSETUP_TEST_DATA) '略過 x.skip'
      & $system.WriteText $skipPath 'git'
      $control = [hashtable]::Synchronized(@{ Skip = $false; SkipPath = $skipPath; Tool = 'node' })
      $other = & $system.Run 'node' @('-e', 'setTimeout(() => {}, 1500)') 60000 $control
      $control.Tool = 'git'
      $skipped = & $system.Run 'node' @('-e', 'setTimeout(() => {}, 30000)') 60000 $control
      @{ other = $other; skipped = $skipped }
    `);
    assert.equal(result.other.ExitCode, 0, "a skip for another item does not stop this one");
    assert.equal(result.skipped.Skipped, true);
    assert.ok(Date.now() - started < 20_000);
  });

  it("reads a state file while it is open, writes a file, and finds a command on PATH", windowsOnly, async () => {
    const result = await runEngine<{ missing: string; open: string; written: string; node: string; none: string | null }>(String.raw`
      $system = New-HostSetupSystem
      $folder = Split-Path $env:HOSTSETUP_TEST_DATA
      $state = Join-Path $folder '狀態.state'
      $writer = New-Object IO.FileStream($state, [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::Read)
      $bytes = (New-Object Text.UTF8Encoding($false)).GetBytes('{"type":"start","tool":"git"}' + [char]10 + '{"type":"inst')
      $writer.Write($bytes, 0, $bytes.Length); $writer.Flush()
      $open = & $system.ReadText $state
      $writer.Dispose()
      & $system.WriteText (Join-Path $folder '略過.skip') 'node'
      & $system.RefreshPath
      @{ missing = (& $system.ReadText (Join-Path $folder 'none.state')); open = $open; written = [IO.File]::ReadAllText((Join-Path $folder '略過.skip')); node = (& $system.FindCommand 'node'); none = (& $system.FindCommand 'no-such-tool-x') }
    `);
    assert.equal(result.missing, "");
    assert.equal(result.open, '{"type":"start","tool":"git"}\n{"type":"inst');
    assert.equal(result.written, "node");
    assert.match(result.node, /node\.exe$/i);
    assert.equal(result.none, null);
  });

  it("builds an encoded command that runs the elevated install with the tools and paths as parameters, under the command line limit", windowsOnly, async () => {
    // 不提權：以 powershell.exe -EncodedCommand 直接執行同一個命令，引擎之後換成不安裝任何東西的 system。
    const result = await runEngine<{ length: number; state: string; log: string; exitCode: number; before: boolean; pids: string; pid: number }>(String.raw`
      $fake = @'
      function New-HostSetupSystem {
        @{
          Run = {
            param([string]$Command, [string[]]$Arguments, [int]$TimeoutMs, $Control)
            $line = ($Command + ' ' + ($Arguments -join ' ')).Trim()
            $output = switch ($line) {
              'git --version' { 'git version 2.47.0.windows.1' }
              'node --version' { 'v24.11.1' }
              'node -p Boolean(process.release.lts)' { 'true' }
              'npm --version' { '11.6.2' }
              default { '假的安裝：' + $line + '；TLS：' + [Net.ServicePointManager]::SecurityProtocol }
            }
            @{ ExitCode = 0; Output = $output; NotFound = $false; TimedOut = $false; Skipped = $false }
          }
          AppendText = { param([string]$Path, [string]$Text) Add-HostSetupText $Path $Text }
          ReadText = { param([string]$Path) Read-HostSetupText $Path }
          ProcessExists = { param([int]$Id) Add-HostSetupText ($env:HOSTSETUP_PROCESS_LOG) ([string]$Id + ' '); $true }
          Sleep = { param([int]$Milliseconds) Start-Sleep -Milliseconds $Milliseconds }
          Now = { Get-Date }
          FindCommand = { param([string]$Name) if ($Name -eq 'winget') { 'C:\winget.exe' } }
        }
      }
'@
      $code = $HostSetupEngine.ToString() + [char]10 + $HostSetupSystem.ToString() + [char]10 + $fake
      $folder = Join-Path (Split-Path $env:HOSTSETUP_TEST_DATA) ('提權 O''Neil' + [char]0x2019 + 's $x')
      $base = Join-Path $folder 'VansPod-HostSetup-1'
      $request = @{ Tools = @('git', 'node'); StatePath = $base + '.state'; SkipPath = $base + '.skip'; WingetPath = $base + '.winget'; LogPath = $base + '.log'; DownloadFolder = $base; MainProcessId = $PID }
      $env:HOSTSETUP_PROCESS_LOG = $base + '.pids'
      $encoded = New-HostSetupElevatedCommand $code $request
      $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
      $process = Start-Process -FilePath $powershell -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $encoded) -WindowStyle Hidden -PassThru
      # 提權程序先等主畫面準備 winget：信號寫入以前，它不會開始安裝。
      Start-Sleep -Milliseconds 1500
      $before = Test-Path $request.StatePath
      Add-HostSetupText $request.WingetPath 'ready'
      $process.WaitForExit()
      $utf8 = New-Object Text.UTF8Encoding($false)
      @{ length = $encoded.Length; exitCode = $process.ExitCode; before = $before; pids = [IO.File]::ReadAllText($env:HOSTSETUP_PROCESS_LOG, $utf8).Trim(); pid = $PID
         state = [IO.File]::ReadAllText($request.StatePath, $utf8); log = [IO.File]::ReadAllText($request.LogPath, $utf8) }
    `);
    console.log(`elevated -EncodedCommand: ${result.length} characters`);
    assert.ok(result.length < 30_000, `length ${result.length}`);
    assert.equal(result.exitCode, 0);
    assert.equal(result.before, false, "nothing is installed before the winget signal");
    assert.ok(result.pids.split(" ").length >= 2 && result.pids.split(" ").every((id) => Number(id) === result.pid), `checks the main process: ${result.pids}`);
    const events = result.state.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(events.map((event) => [event.type, event.tool ?? null]), [
      ["start", "git"], ["installing", "git"], ["verifying", "git"], ["result", "git"],
      ["start", "node"], ["installing", "node"], ["verifying", "node"], ["result", "node"], ["elevatedFinished", null],
    ]);
    assert.equal(events[3].outcome, "succeeded");
    assert.equal(events[7].version, "v24.11.1");
    assert.match(result.log, /== Git ==\r\n指令：winget install --id Git\.Git -e --source winget/);
    assert.match(result.log, /假的安裝：winget install --id OpenJS\.NodeJS\.LTS .*；TLS：.*Tls12/, "the elevated process turns on TLS 1.2");
  });

  it("tells whether a process still exists", windowsOnly, async () => {
    const result = await runEngine<{ self: boolean; ended: boolean }>(String.raw`
      $system = New-HostSetupSystem
      $ended = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', 'exit' -WindowStyle Hidden -PassThru
      $ended.WaitForExit()
      @{ self = (& $system.ProcessExists $PID); ended = (& $system.ProcessExists $ended.Id) }
    `);
    assert.deepEqual(result, { self: true, ended: false });
  });

  it("turns on TLS 1.2 in the main window", windowsOnly, async () => {
    const result = await runEngine<{ before: string; after: string }>(String.raw`
      [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls
      $before = [string][Net.ServicePointManager]::SecurityProtocol
      $null = New-HostSetupSystem
      @{ before = $before; after = [string][Net.ServicePointManager]::SecurityProtocol }
    `);
    assert.equal(result.before, "Tls");
    assert.match(result.after, /Tls12/);
  });

  it("knows the Windows build, reads JSON from the web, expands a zip, and reports an Add-AppxPackage error", windowsOnly, async () => {
    const server = http.createServer((request, response) => {
      if (request.url === "/latest") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ agent: request.headers["user-agent"], accept: request.headers.accept, assets: [{ name: "gh_2.106.1_windows_amd64.msi" }] }));
      } else if (request.url === "/index") {
        response.end(JSON.stringify([{ version: "v26.15.0", lts: "Lithium" }, { version: "v24.11.1", lts: "Krypton" }]));
      } else {
        response.writeHead(403);
        response.end("rate limit");
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      type Fetch = { Ok: boolean; Status: number | null; Error: string | null; Value: unknown };
      const result = await runEngine<{ build: number; latest: Fetch; index: Fetch; limited: Fetch; files: string[]; folder: string; appx: { Ok: boolean; Error: string } }>(String.raw`
        $system = New-HostSetupSystem
        $folder = Join-Path (Split-Path $env:HOSTSETUP_TEST_DATA) '壓縮 O''Neil'
        $source = Join-Path $folder 'source'
        [void](New-Item -ItemType Directory -Path (Join-Path $source 'x64'), (Join-Path $source 'arm64'))
        [IO.File]::WriteAllText((Join-Path $source 'x64a_x64.appx'), 'a')
        [IO.File]::WriteAllText((Join-Path $source 'arm64a_arm64.appx'), 'b')
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $zip = Join-Path $folder 'deps.zip'
        [IO.Compression.ZipFile]::CreateFromDirectory($source, $zip)
        $target = Join-Path $folder 'out'
        [void](& $system.ExpandArchive $zip $target)
        $files = @(& $system.ExpandArchive $zip $target)
        @{
          build = (& $system.WindowsBuild)
          latest = (& $system.FetchJson ($data.base + '/latest')); index = (& $system.FetchJson ($data.base + '/index')); limited = (& $system.FetchJson ($data.base + '/limited'))
          files = $files; folder = $target
          appx = (& $system.AddAppx (Join-Path $folder 'missing.msixbundle') @((Join-Path $folder 'missing.appx')))
        }
      `, { base });
      assert.ok(result.build >= 10240, String(result.build));
      assert.equal(result.latest.Ok, true);
      const latest = result.latest.Value as { agent: string; accept: string; assets: { name: string }[] };
      assert.equal(latest.assets[0].name, "gh_2.106.1_windows_amd64.msi");
      assert.ok(latest.agent, "GitHub needs a User-Agent");
      assert.equal(latest.accept, "application/json");
      assert.deepEqual((result.index.Value as { version: string }[]).map((entry) => entry.version), ["v26.15.0", "v24.11.1"]);
      assert.deepEqual([result.limited.Ok, result.limited.Status], [false, 403]);
      assert.deepEqual(result.files.map((file) => path.win32.relative(result.folder, file)).sort(), ["arm64\a_arm64.appx", "x64\a_x64.appx"], "expands twice into the same folder");
      assert.equal(result.appx.Ok, false);
      assert.ok(result.appx.Error);
    } finally {
      server.close();
    }
  });

  it("runs a program by its full path", windowsOnly, async () => {
    const result = await runEngine<RunResult>(String.raw`
      $system = New-HostSetupSystem
      & $system.Run (Join-Path $env:SystemRoot 'System32\cmd.exe') @('/d', '/c', 'exit 4') 15000
    `);
    assert.equal(result.ExitCode, 4);
  });

  it("checks the Authenticode signature of a file", windowsOnly, async () => {
    const result = await runEngine<{ Status: string; Subject: string }[]>(String.raw`
      $system = New-HostSetupSystem
      @((& $system.Signature (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe')), (& $system.Signature $env:HOSTSETUP_TEST_DATA))
    `);
    assert.equal(result[0].Status, "Valid");
    assert.match(result[0].Subject, /(?:^|,\s*)O=Microsoft Corporation(?:,|$)/);
    assert.notEqual(result[1].Status, "Valid");
  });

  it("knows the CPU, the time, and the %TEMP% folder of the user, and appends UTF-8 text to a file", windowsOnly, async () => {
    const result = await runEngine<{ architecture: string; temp: string; year: number; text: string }>(String.raw`
      $system = New-HostSetupSystem
      $file = Join-Path (Split-Path $env:HOSTSETUP_TEST_DATA) '紀錄\host setup.log'
      & $system.AppendText $file "第一行` + "`r`n" + String.raw`"
      & $system.AppendText $file 'second'
      & $system.RemoveFile $env:HOSTSETUP_TEST_DATA
      @{ architecture = (& $system.Architecture); temp = (& $system.TempFolder); year = (& $system.Now).Year; text = [IO.File]::ReadAllText($file); dataLeft = (Test-Path -LiteralPath $env:HOSTSETUP_TEST_DATA) }
    `);
    assert.match(result.architecture, /^(AMD64|ARM64|X86)$/);
    // runner 的 %TEMP% 可能是 8.3 短路徑（RUNNER~1）；兩邊都轉成長路徑再比對。
    const longPath = (folder: string) => fs.realpathSync.native(folder).toLowerCase();
    assert.equal(longPath(result.temp), longPath(os.tmpdir()));
    assert.equal(result.year, new Date().getFullYear());
    assert.equal(result.text, "第一行\r\nsecond");
    assert.equal((result as unknown as { dataLeft: boolean }).dataLeft, false);
  });

  it("downloads a file with progress, and reports an HTTP error and an incomplete download", windowsOnly, async () => {
    const body = Buffer.alloc(300_000, 7);
    const server = http.createServer((request, response) => {
      if (request.url === "/ok") {
        response.writeHead(200, { "Content-Length": body.length });
        response.end(body);
      } else if (request.url === "/short") {
        response.writeHead(200, { "Content-Length": 1000 });
        response.write(Buffer.alloc(10));
        setTimeout(() => response.destroy(), 50);
      } else {
        response.writeHead(404);
        response.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    type Download = { Ok: boolean; Status: number | null; Error: string | null };
    try {
      const result = await runEngine<{ ok: Download; size: number; last: number[]; missing: Download; short: Download; shortLeft: boolean }>(String.raw`
        $system = New-HostSetupSystem
        $control = [hashtable]::Synchronized(@{ Skip = $false })
        $folder = Join-Path (Split-Path $env:HOSTSETUP_TEST_DATA) '下載 x'
        $progress = New-Object System.Collections.ArrayList
        $onProgress = { param($Received, $Total) [void]$progress.Add(@($Received, $Total)) }
        $ok = & $system.Download ($data.base + '/ok') (Join-Path $folder 'a.exe') 30000 $control $onProgress
        $missing = & $system.Download ($data.base + '/missing') (Join-Path $folder 'b.exe') 30000 $control $null
        $short = & $system.Download ($data.base + '/short') (Join-Path $folder 'c.exe') 30000 $control $null
        @{ ok = $ok; size = (Get-Item -LiteralPath (Join-Path $folder 'a.exe')).Length; last = $progress[$progress.Count - 1]; missing = $missing; short = $short; shortLeft = (Test-Path -LiteralPath (Join-Path $folder 'c.exe')) }
      `, { base });
      assert.equal(result.ok.Ok, true);
      assert.equal(result.size, body.length);
      assert.deepEqual(result.last, [body.length, body.length]);
      assert.equal(result.missing.Ok, false);
      assert.equal(result.missing.Status, 404);
      assert.equal(result.short.Ok, false);
      assert.equal(result.short.Status, null);
      assert.ok(result.short.Error);
      assert.equal(result.shortLeft, false, "a partial file is deleted");
    } finally {
      server.close();
    }
  });
});

type Outcome = "succeeded" | "failed" | "ready" | "notChosen";
type InstallResult = { tool: Tool; label: string; outcome: Outcome; version: string | null; reason: string | null; cause: string | null };
type Call = { op: string; command?: string; args?: string[]; timeoutMs?: number; url?: string; destination?: string; path?: string; ms?: number };
type DownloadOutcome = { ok?: boolean; status?: number; error?: string; timedOut?: boolean; skipped?: boolean };
type Signature = { status: string; subject: string };
type InstallOptions = {
  downloads?: DownloadOutcome[]; signature?: Signature; signatures?: Record<string, Signature>; architecture?: string; elevation?: "refused" | "error" | "crash";
  commandPaths?: Record<string, string | (string | null)[]>; windowsBuild?: number; json?: Record<string, { value?: unknown; status?: number; error?: string }>; appx?: "fail"; userPath?: string;
};
type InstallRun = { results: InstallResult[]; calls: Call[]; events: (ProgressEvent & Record<string, unknown>)[]; log: string; logPath: string; pid: number };

const CODE_READY: FakeCheck = { command: "code", args: ["--version"], stdout: "1.105.1\nabc123\nx64\n" };
const UV_READY: FakeCheck = { command: "uv", args: ["--version"], stdout: "uv 0.5.1 (abc 2024-10-01)\n" };
const VSCODE_SETUP: FakeCheck = { command: "VSCodeUserSetup-x64.exe", exitCode: 0 };
const UV_SCRIPT: FakeCheck = { command: "powershell.exe", exitCode: 0 };
const FAKE_TEMP = String.raw`C:\Users\學生 O'Neil\AppData\Local\Temp`;
const SESSION = "VansPod-HostSetup-20261210-093000";

/** 依偵測結果與要安裝的項目執行安裝流程（假 system）。沒在 states 中的項目已就緒。 */
function install(states: Partial<Record<Tool, Readiness["readiness"]>>, tools: Tool[], checks: FakeCheck[], options: InstallOptions = {}) {
  return runEngine<InstallRun>(String.raw`
    $system = New-FakeSystem $data.checks $data.options
    $session = New-HostSetupSession -System $system
    $events = New-Object System.Collections.ArrayList
    $results = Invoke-HostSetupInstall -System $system -Session $session -Items $data.items -Tools $data.tools -Report { param($e) [void]$events.Add($e) }
    @{ results = @($results); calls = @($system.Calls); events = @($events); log = [string]$system.Files[$session.LogPath]; logPath = $session.LogPath; pid = $PID }
  `, { items: detected(states), tools, checks, options });
}

function resultOf(run: InstallRun, tool: Tool): InstallResult {
  return run.results.find((result) => result.tool === tool)!;
}

function runs(run: InstallRun): string[] {
  return run.calls.filter((call) => call.op === "Run").map((call) => path.win32.basename(call.command!));
}

describe("Host Setup user installs (Seam B)", () => {
  it("installs only VS Code and uv without an elevated process, and verifies both", windowsOnly, async () => {
    const run = await install({ vscode: "missing", uv: "needsRepair" }, ["vscode", "uv"], [VSCODE_SETUP, UV_SCRIPT, CODE_READY, UV_READY]);
    assert.equal(run.calls.filter((call) => call.op === "StartElevated").length, 0);
    assert.deepEqual(runs(run), ["VSCodeUserSetup-x64.exe", "code", "powershell.exe", "uv"]);
    assert.deepEqual(resultOf(run, "vscode"), { tool: "vscode", label: "VS Code", outcome: "succeeded", version: "1.105.1", reason: null, cause: null });
    assert.deepEqual(resultOf(run, "uv"), { tool: "uv", label: "uv", outcome: "succeeded", version: "uv 0.5.1 (abc 2024-10-01)", reason: null, cause: null });
    assert.equal(resultOf(run, "git").outcome, "ready");
    assert.deepEqual(run.results.map((result) => result.tool), ["git", "node", "pwsh", "gh", "vscode", "uv", "vanspod"]);
  });

  it("still installs uv when VS Code fails", windowsOnly, async () => {
    const run = await install({ vscode: "missing", uv: "missing" }, ["vscode", "uv"],
      [{ command: "VSCodeUserSetup-x64.exe", exitCode: 1 }, UV_SCRIPT, UV_READY]);
    assert.equal(resultOf(run, "vscode").outcome, "failed");
    assert.equal(resultOf(run, "vscode").reason, "安裝失敗（結束碼 1），安裝後仍偵測不到");
    assert.equal(resultOf(run, "uv").outcome, "succeeded");
    assert.deepEqual(runs(run), ["VSCodeUserSetup-x64.exe", "code", "powershell.exe", "uv"]);
  });

  it("records a failure when the installer exits with 0 but the verification fails", windowsOnly, async () => {
    const run = await install({ uv: "missing" }, ["uv"], [UV_SCRIPT, { command: "uv", args: ["--version"], exitCode: 2 }]);
    assert.deepEqual(resultOf(run, "uv"), { tool: "uv", label: "uv", outcome: "failed", version: null,
      reason: "安裝後仍需要修復：uv --version 失敗（結束碼 2）", cause: "verify" });
  });

  it("does not run the VS Code installer when the signature is not valid or the signer is not Microsoft", windowsOnly, async () => {
    const signatures = [
      { status: "HashMismatch", subject: "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US" },
      { status: "Valid", subject: "CN=Microsoft Corporation Evil, O=Microsoft Corporation Evil, C=US" },
    ];
    for (const signature of signatures) {
      const run = await install({ vscode: "missing" }, ["vscode"], [VSCODE_SETUP, CODE_READY], { signature });
      assert.deepEqual(runs(run), [], signature.status);
      assert.equal(resultOf(run, "vscode").outcome, "failed");
      assert.equal(resultOf(run, "vscode").cause, "signature");
      assert.ok(resultOf(run, "vscode").reason!.includes(`簽章驗證失敗（${signature.status}，簽署者 ${signature.subject}）`));
      assert.deepEqual(run.calls.filter((call) => call.op === "RemoveFile").map((call) => call.path),
        [path.win32.join(FAKE_TEMP, SESSION, "VSCodeUserSetup-x64.exe")]);
    }
  });

  it("records a timeout and a skip as failures with different reasons and goes on to the next item", windowsOnly, async () => {
    const timedOut = await install({ vscode: "missing", uv: "missing" }, ["vscode", "uv"],
      [{ command: "VSCodeUserSetup-x64.exe", exitCode: null, timedOut: true }, UV_SCRIPT, UV_READY]);
    const skipped = await install({ vscode: "missing", uv: "missing" }, ["vscode", "uv"],
      [{ command: "VSCodeUserSetup-x64.exe", exitCode: null, skipped: true }, UV_SCRIPT, UV_READY]);
    for (const run of [timedOut, skipped]) {
      assert.equal(resultOf(run, "vscode").outcome, "failed");
      assert.equal(resultOf(run, "uv").outcome, "succeeded");
      assert.deepEqual(runs(run), ["VSCodeUserSetup-x64.exe", "powershell.exe", "uv"], "no verification after a stop");
    }
    assert.equal(resultOf(timedOut, "vscode").cause, "timeout");
    assert.equal(resultOf(skipped, "vscode").cause, "skipped");
    assert.match(resultOf(timedOut, "vscode").reason!, /20 分鐘/);
    assert.match(resultOf(skipped, "vscode").reason!, /略過/);
    assert.notEqual(resultOf(timedOut, "vscode").reason, resultOf(skipped, "vscode").reason);
  });

  it("gives each item 20 minutes for the download and the install", windowsOnly, async () => {
    const run = await install({ vscode: "missing", uv: "missing" }, ["vscode", "uv"], [VSCODE_SETUP, UV_SCRIPT, CODE_READY, UV_READY]);
    const installs = run.calls.filter((call) => call.op === "Download" || (call.op === "Run" && ["VSCodeUserSetup-x64.exe", "powershell.exe"].includes(path.win32.basename(call.command!))));
    assert.equal(installs.length, 3);
    assert.ok(installs.every((call) => call.timeoutMs === 20 * 60 * 1000));
  });

  it("stops a download on a skip or a timeout like an install", windowsOnly, async () => {
    const run = await install({ vscode: "missing", uv: "missing" }, ["vscode", "uv"], [VSCODE_SETUP, UV_SCRIPT, UV_READY], { downloads: [{ skipped: true }] });
    assert.equal(resultOf(run, "vscode").cause, "skipped");
    assert.equal(run.calls.filter((call) => call.op === "Download").length, 1);
    assert.equal(resultOf(run, "uv").outcome, "succeeded");
  });

  it("downloads the VS Code user installer for the CPU of the computer and runs it silently", windowsOnly, async () => {
    const x64 = await install({ vscode: "missing" }, ["vscode"], [VSCODE_SETUP, CODE_READY]);
    const arm = await install({ vscode: "missing" }, ["vscode"], [{ command: "VSCodeUserSetup-arm64.exe" }, CODE_READY], { architecture: "ARM64" });
    assert.deepEqual(x64.calls.find((call) => call.op === "Download")!.url, "https://update.code.visualstudio.com/latest/win32-x64-user/stable");
    assert.deepEqual(arm.calls.find((call) => call.op === "Download")!.url, "https://update.code.visualstudio.com/latest/win32-arm64-user/stable");
    const setup = x64.calls.find((call) => call.op === "Run")!;
    assert.equal(setup.command, path.win32.join(FAKE_TEMP, SESSION, "VSCodeUserSetup-x64.exe"));
    assert.deepEqual(setup.args, ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART",
      "/MERGETASKS=desktopicon,addcontextmenufiles,addcontextmenufolders,addtopath,!runcode", "/LOG=" + path.win32.join(FAKE_TEMP, SESSION, "VSCodeUserSetup-x64.log")]);
    assert.equal(arm.results.find((result) => result.tool === "vscode")!.outcome, "succeeded");
  });

  it("does not install VS Code on a CPU without a VS Code installer", windowsOnly, async () => {
    const run = await install({ vscode: "missing" }, ["vscode"], [VSCODE_SETUP, CODE_READY], { architecture: "x86" });
    assert.equal(run.calls.filter((call) => call.op === "Download").length, 0);
    assert.equal(resultOf(run, "vscode").reason, "無法判斷 Windows 架構（X86），VS Code 只提供 x64 與 arm64 安裝檔");
  });

  it("retries only a temporary download error, at most three times", windowsOnly, async () => {
    const temporary = await install({ vscode: "missing" }, ["vscode"], [VSCODE_SETUP, CODE_READY], { downloads: [{ status: 503 }, { error: "連線中斷" }] });
    assert.equal(temporary.calls.filter((call) => call.op === "Download").length, 3);
    assert.deepEqual(temporary.calls.filter((call) => call.op === "Sleep").map((call) => call.ms), [2000, 2000]);
    assert.equal(resultOf(temporary, "vscode").outcome, "succeeded");

    const always = await install({ vscode: "missing" }, ["vscode"], [VSCODE_SETUP, CODE_READY], { downloads: [{ status: 500 }, { status: 429 }, { error: "連線中斷" }] });
    assert.equal(resultOf(always, "vscode").reason, "下載失敗：連線中斷（已嘗試 3 次）");
    assert.deepEqual(runs(always), []);

    const notFound = await install({ vscode: "missing" }, ["vscode"], [VSCODE_SETUP, CODE_READY], { downloads: [{ status: 404 }] });
    assert.equal(notFound.calls.filter((call) => call.op === "Download").length, 1);
    assert.equal(resultOf(notFound, "vscode").reason, "下載失敗：下載失敗（HTTP 404）（已嘗試 1 次）");
  });

  it("runs the official uv install script with TLS 1.2", windowsOnly, async () => {
    const run = await install({ uv: "missing" }, ["uv"], [UV_SCRIPT, UV_READY]);
    const script = run.calls.find((call) => call.op === "Run")!;
    assert.equal(script.command, "powershell.exe");
    assert.deepEqual(script.args!.slice(0, 3), ["-ExecutionPolicy", "ByPass", "-c"]);
    assert.match(script.args![3], /Tls12; irm https:\/\/astral\.sh\/uv\/install\.ps1 \| iex$/);
  });

  it("reports the current item and its progress, then the results", windowsOnly, async () => {
    const run = await install({ vscode: "missing", uv: "missing" }, ["vscode", "uv"], [VSCODE_SETUP, UV_SCRIPT, CODE_READY, UV_READY]);
    assert.deepEqual(run.events.map((event) => [event.type, event.tool ?? null]), [
      ["start", "vscode"], ["downloading", "vscode"], ["downloadProgress", "vscode"], ["downloadProgress", "vscode"], ["installing", "vscode"], ["verifying", "vscode"], ["result", "vscode"],
      ["start", "uv"], ["installing", "uv"], ["verifying", "uv"], ["result", "uv"],
      ["installFinished", null],
    ]);
    assert.deepEqual(run.events[3], { type: "downloadProgress", tool: "vscode", received: 1024, total: 1024 });
    const finished = run.events.at(-1)!;
    assert.equal(finished.logPath, path.win32.join(FAKE_TEMP, `${SESSION}.log`));
    assert.equal((finished.results as InstallResult[]).length, 7);
  });

  it("writes each item, its command, exit code, output and result to the log in %TEMP%", windowsOnly, async () => {
    const run = await install({ uv: "missing" }, ["uv"], [{ command: "powershell.exe", exitCode: 0, stdout: "installing to C:\\Users\\學生\\.local\\bin\n" }, UV_READY]);
    assert.equal(run.logPath, path.win32.join(FAKE_TEMP, "VansPod-HostSetup-20261210-093000.log"));
    assert.match(run.log, /== uv ==\r\n指令：powershell\.exe -ExecutionPolicy ByPass -c .*\r\n結束碼：0\r\n輸出：\r\ninstalling to C:\\Users\\學生\\\.local\\bin\r\n結果：成功：uv 0\.5\.1/);
  });

  it("plans the machine tools for the elevated process and the user tools for the main window", windowsOnly, async () => {
    const plan = await runEngine<{ elevated: Tool[]; main: Tool[] }>(String.raw`New-HostSetupInstallPlan -Tools @('uv', 'gh', 'vanspod', 'git', 'vscode')`);
    assert.deepEqual(plan, { elevated: ["git", "gh"], main: ["vscode", "uv", "vanspod"] });
    await assert.rejects(runEngine(String.raw`New-HostSetupInstallPlan -Tools @('uv', 'calc')`), /Invalid tool: calc/);
  });
});

const WINGET_IDS: Record<string, string> = { git: "Git.Git", node: "OpenJS.NodeJS.LTS", pwsh: "Microsoft.PowerShell", gh: "GitHub.cli" };
const WINGET_OK: FakeCheck = { command: "winget", exitCode: 0 };
const GIT_READY: FakeCheck = { command: "git", args: ["--version"], stdout: "git version 2.47.0.windows.1\n" };
const NODE_READY: FakeCheck[] = [
  { command: "node", args: ["--version"], stdout: "v24.11.1\n" },
  { command: "node", args: ["-p", "Boolean(process.release.lts)"], stdout: "true\n" },
  { command: "npm", args: ["--version"], stdout: "11.6.2\n" },
];
const PWSH_READY: FakeCheck = { command: "pwsh", args: ["--version"], stdout: "PowerShell 7.4.6\n" };
const GH_READY: FakeCheck = { command: "gh", args: ["--version"], stdout: "gh version 2.106.1 (2026-11-20)\nhttps://github.com/cli/cli/releases/tag/v2.106.1\n" };
const MACHINE_READY: FakeCheck[] = [GIT_READY, ...NODE_READY, PWSH_READY, GH_READY];

/** 安裝指令：winget 加上套件 ID，其他指令只取檔名。 */
function installCommands(run: InstallRun): string[] {
  return run.calls.filter((call) => call.op === "Run" && ["winget", "VSCodeUserSetup-x64.exe", "powershell.exe"].includes(path.win32.basename(call.command!)))
    .map((call) => (call.command === "winget" ? `winget ${call.args![call.args!.indexOf("--id") + 1]}` : path.win32.basename(call.command!)));
}

describe("Host Setup elevated installs (Seam B)", () => {
  it("installs the machine tools with winget in one elevated process, before VS Code and uv", windowsOnly, async () => {
    const run = await install({ git: "missing", node: "needsRepair", pwsh: "missing", gh: "missing", vscode: "missing", uv: "missing" },
      ["uv", "gh", "vscode", "pwsh", "node", "git"], [WINGET_OK, ...MACHINE_READY, VSCODE_SETUP, UV_SCRIPT, CODE_READY, UV_READY]);
    const starts = run.calls.filter((call) => call.op === "StartElevated") as (Call & { tools: Tool[] })[];
    assert.equal(starts.length, 1);
    assert.deepEqual(starts[0].tools, ["git", "node", "pwsh", "gh"]);
    assert.deepEqual(installCommands(run), ["winget Git.Git", "winget OpenJS.NodeJS.LTS", "winget Microsoft.PowerShell", "winget GitHub.cli", "VSCodeUserSetup-x64.exe", "powershell.exe"]);
    assert.deepEqual(run.calls.find((call) => call.op === "Run")!.args,
      ["install", "--id", "Git.Git", "-e", "--source", "winget", "--disable-interactivity", "-h", "--accept-package-agreements", "--accept-source-agreements"]);
    assert.deepEqual(run.results.map((result) => [result.tool, result.outcome, result.version]), [
      ["git", "succeeded", "git version 2.47.0.windows.1"], ["node", "succeeded", "v24.11.1"], ["pwsh", "succeeded", "PowerShell 7.4.6"],
      ["gh", "succeeded", "gh version 2.106.1 (2026-11-20)"], ["vscode", "succeeded", "1.105.1"], ["uv", "succeeded", "uv 0.5.1 (abc 2024-10-01)"], ["vanspod", "ready", null],
    ]);
  });

  it("does not start the elevated process when no machine tool is chosen", windowsOnly, async () => {
    const run = await install({ git: "missing", uv: "missing" }, ["uv"], [UV_SCRIPT, UV_READY]);
    assert.equal(run.calls.filter((call) => call.op === "StartElevated").length, 0);
    assert.equal(resultOf(run, "git").outcome, "notChosen");
  });

  it("passes the state, skip, winget, log and download paths in the %TEMP% of the user and the main process id to the elevated process", windowsOnly, async () => {
    const run = await install({ gh: "missing" }, ["gh"], [WINGET_OK, GH_READY]);
    const { mainProcessId, ...start } = run.calls.find((call) => call.op === "StartElevated") as unknown as Record<string, unknown>;
    assert.deepEqual(start, { op: "StartElevated", tools: ["gh"], statePath: path.win32.join(FAKE_TEMP, `${SESSION}.state`), skipPath: path.win32.join(FAKE_TEMP, `${SESSION}.skip`),
      wingetPath: path.win32.join(FAKE_TEMP, `${SESSION}.winget`), logPath: path.win32.join(FAKE_TEMP, `${SESSION}.log`), downloadFolder: path.win32.join(FAKE_TEMP, SESSION) });
    assert.equal(mainProcessId, run.pid, "the id of the main window's process");
    assert.ok(run.calls.some((call) => call.op === "RemoveFile" && call.path === path.win32.join(FAKE_TEMP, `${SESSION}.winget`)), "the winget file is deleted at the end");
  });

  it("records the four machine tools as failed without administrator rights when the user refuses UAC, and still installs VS Code and uv", windowsOnly, async () => {
    const run = await install({ git: "missing", node: "missing", pwsh: "missing", gh: "missing", vscode: "missing", uv: "missing" },
      ["git", "node", "pwsh", "gh", "vscode", "uv"], [WINGET_OK, ...MACHINE_READY, VSCODE_SETUP, UV_SCRIPT, CODE_READY, UV_READY], { elevation: "refused" });
    for (const tool of ["git", "node", "pwsh", "gh"] as Tool[]) {
      assert.deepEqual(resultOf(run, tool), { tool, label: resultOf(run, tool).label, outcome: "failed", version: null, reason: "未取得系統管理員權限", cause: "elevation" });
    }
    assert.deepEqual(installCommands(run), ["VSCodeUserSetup-x64.exe", "powershell.exe"]);
    assert.equal(resultOf(run, "vscode").outcome, "succeeded");
    assert.equal(resultOf(run, "uv").outcome, "succeeded");
    assert.deepEqual(run.events.filter((event) => event.type === "result").map((event) => event.tool), ["git", "node", "pwsh", "gh", "vscode", "uv"]);
    assert.match(run.log, /未取得系統管理員權限/);
  });

  it("records the machine tools as failed when the elevated process cannot start or ends without its results", windowsOnly, async () => {
    const error = await install({ git: "missing" }, ["git"], [WINGET_OK, GIT_READY], { elevation: "error" });
    assert.equal(resultOf(error, "git").cause, "elevation");
    assert.equal(resultOf(error, "git").reason, "無法啟動提權的安裝程序：找不到 powershell.exe");
    const crash = await install({ git: "missing", uv: "missing" }, ["git", "uv"], [WINGET_OK, GIT_READY, UV_SCRIPT, UV_READY], { elevation: "crash" });
    assert.deepEqual([resultOf(crash, "git").outcome, resultOf(crash, "git").cause, resultOf(crash, "git").reason], ["failed", "elevated", "提權的安裝程序沒有完成就結束了"]);
    assert.equal(resultOf(crash, "uv").outcome, "succeeded");
  });

  it("goes on to the next machine tool when one fails", windowsOnly, async () => {
    const run = await install({ git: "missing", node: "missing" }, ["git", "node"],
      [{ command: "winget", args: ["install", "--id", "Git.Git", "-e", "--source", "winget", "--disable-interactivity", "-h", "--accept-package-agreements", "--accept-source-agreements"], exitCode: 1 }, WINGET_OK, ...NODE_READY]);
    assert.deepEqual(resultOf(run, "git"), { tool: "git", label: "Git", outcome: "failed", version: null, reason: "安裝失敗（結束碼 1），安裝後仍偵測不到", cause: "verify" });
    assert.equal(resultOf(run, "node").outcome, "succeeded");
    assert.deepEqual(installCommands(run), ["winget Git.Git", "winget OpenJS.NodeJS.LTS"]);
  });

  it("accepts the winget exit codes for a reboot and for a package that is already installed", windowsOnly, async () => {
    for (const exitCode of [3010, -1978335189]) {
      const run = await install({ git: "needsRepair" }, ["git"], [{ command: "winget", exitCode }, GIT_READY]);
      assert.equal(resultOf(run, "git").outcome, "succeeded", String(exitCode));
    }
  });

  it("stops the process tree on a timeout or a skip in the elevated process, records each with its own reason, and goes on", windowsOnly, async () => {
    const stops: FakeCheck[] = [{ command: "winget", exitCode: null, timedOut: true }, { command: "winget", exitCode: null, skipped: true }, WINGET_OK];
    const run = await install({ git: "missing", node: "missing", pwsh: "missing" }, ["git", "node", "pwsh"], [...stops, PWSH_READY]);
    assert.equal(resultOf(run, "git").cause, "timeout");
    assert.match(resultOf(run, "git").reason!, /20 分鐘/);
    assert.equal(resultOf(run, "node").cause, "skipped");
    assert.match(resultOf(run, "node").reason!, /略過/);
    assert.equal(resultOf(run, "pwsh").outcome, "succeeded");
    assert.deepEqual(runs(run), ["winget", "winget", "winget", "pwsh"], "no verification after a stop");
    assert.ok(run.calls.filter((call) => call.op === "Run").every((call) => call.timeoutMs === 20 * 60 * 1000 || call.timeoutMs === 15_000));
  });

  it("records a failure with the reason when an old Node.js is still first on PATH after the repair", windowsOnly, async () => {
    const old: FakeCheck[] = [
      { command: "node", args: ["--version"], stdout: "v22.11.0\n" },
      { command: "node", args: ["-p", "Boolean(process.release.lts)"], stdout: "true\n" },
      { command: "npm", args: ["--version"], stdout: "10.9.0\n" },
    ];
    const run = await install({ node: "needsRepair" }, ["node"], [WINGET_OK, ...old], { commandPaths: { node: "C:\\nvm4w\\nodejs\\node.exe" } });
    const node = resultOf(run, "node");
    assert.equal(node.outcome, "failed");
    assert.equal(node.cause, "verify");
    assert.match(node.reason!, /PATH 上第一個找到的 Node\.js 仍是舊版 v22\.11\.0（C:\\nvm4w\\nodejs\\node\.exe）/);
    assert.match(node.reason!, /不移除舊版/);
  });

  it("shows the progress of the elevated process and writes its output into the same log", windowsOnly, async () => {
    const run = await install({ git: "missing", uv: "missing" }, ["git", "uv"],
      [{ command: "winget", exitCode: 0, stdout: "已成功安裝 Git\n" }, GIT_READY, UV_SCRIPT, UV_READY]);
    assert.deepEqual(run.events.map((event) => [event.type, event.tool ?? null]), [
      ["start", "git"], ["installing", "git"], ["verifying", "git"], ["result", "git"],
      ["start", "uv"], ["installing", "uv"], ["verifying", "uv"], ["result", "uv"],
      ["installFinished", null],
    ]);
    assert.match(run.log, /== Git ==\r\n指令：winget install --id Git\.Git .*\r\n結束碼：0\r\n輸出：\r\n已成功安裝 Git\r\n結果：成功：git version 2\.47\.0\.windows\.1\r\n[\s\S]*== uv ==/);
  });

  it("reads PATH again from the registry after the elevated process ends and before the main window installs", windowsOnly, async () => {
    const run = await install({ node: "missing", vscode: "missing" }, ["node", "vscode"], [WINGET_OK, ...NODE_READY, VSCODE_SETUP, CODE_READY]);
    const ops = run.calls.map((call) => call.op);
    const refresh = ops.indexOf("RefreshPath");
    assert.ok(refresh > ops.lastIndexOf("StartElevated") && refresh > run.calls.map((call) => call.command).lastIndexOf("npm"), "after the elevated process");
    assert.ok(refresh < ops.indexOf("Download"), "before VS Code");
  });

  it("passes a skip from the window to the elevated process as the name of the current item", windowsOnly, async () => {
    const result = await runEngine<{ calls: Call[]; git: InstallResult }>(String.raw`
      $system = New-FakeSystem $data.checks
      $session = New-HostSetupSession -System $system
      $report = { param($e) if ($e.type -eq 'start') { Request-HostSetupSkip $session } }
      $results = Invoke-HostSetupInstall -System $system -Session $session -Items $data.items -Tools @('git') -Report $report
      @{ calls = @($system.Calls); git = $results[0] }
    `, { items: detected({ git: "missing" }), checks: [WINGET_OK, GIT_READY] });
    const writes = result.calls.filter((call) => call.op === "WriteText" && !call.path!.endsWith(".winget")) as (Call & { text: string })[];
    assert.deepEqual(writes.map((call) => [call.path, call.text]), [[path.win32.join(FAKE_TEMP, `${SESSION}.skip`), "git"]]);
  });

  it("accepts only the four machine tool names in the elevated process", windowsOnly, async () => {
    const request = (tools: string[], mainProcessId: unknown = 4242) =>
      ({ Tools: tools, StatePath: "C:\\t\\a.state", SkipPath: "C:\\t\\a.skip", WingetPath: "C:\\t\\a.winget", LogPath: "C:\\t\\a.log", DownloadFolder: "C:\\t\\a", MainProcessId: mainProcessId });
    const elevatedInstall = String.raw`
      $r = $data.request
      Invoke-HostSetupElevatedInstall -System (New-FakeSystem @()) -Request @{ Tools = @($r.Tools); StatePath = $r.StatePath; SkipPath = $r.SkipPath; WingetPath = $r.WingetPath; LogPath = $r.LogPath; DownloadFolder = $r.DownloadFolder; MainProcessId = $r.MainProcessId }
    `;
    const elevatedCommand = String.raw`
      $r = $data.request
      New-HostSetupElevatedCommand 'x' @{ Tools = @($r.Tools); StatePath = $r.StatePath; SkipPath = $r.SkipPath; WingetPath = $r.WingetPath; LogPath = $r.LogPath; DownloadFolder = $r.DownloadFolder; MainProcessId = $r.MainProcessId }
    `;
    for (const tools of [["vscode"], ["vanspod"], ["git", "calc"], ["git'); calc; ('"], ["GIT"], []]) {
      await assert.rejects(runEngine(elevatedInstall, { request: request(tools) }), /Invalid tool/, JSON.stringify(tools));
      await assert.rejects(runEngine(elevatedCommand, { request: request(tools) }), /Invalid tool/, JSON.stringify(tools));
    }
    for (const id of [0, -1, "12; calc", "1.5", null]) {
      await assert.rejects(runEngine(elevatedInstall, { request: request(["git"], id) }), /Invalid process id/, JSON.stringify(id));
      await assert.rejects(runEngine(elevatedCommand, { request: request(["git"], id) }), /Invalid process id/, JSON.stringify(id));
    }
    const start = await runEngine<{ Started: boolean; Refused: boolean; Error: string }>(String.raw`
      $system = New-HostSetupSystem -ElevatedCode 'x'
      & $system.StartElevated @{ Tools = @('calc'); StatePath = 'C:\t\a.state'; SkipPath = 'C:\t\a.skip'; WingetPath = 'C:\t\a.winget'; LogPath = 'C:\t\a.log'; DownloadFolder = 'C:\t\a'; MainProcessId = 4242 }
    `);
    assert.equal(start.Started, false, "an invalid name never reaches UAC");
    assert.equal(start.Refused, false);
    assert.match(start.Error, /Invalid tool: calc/);
  });
});

const NPM_PREFIX_PATH = String.raw`C:\Users\學生 O'Neil\AppData\Roaming\npm`;
const NPM_PREFIX: FakeCheck = { command: "npm", args: ["prefix", "-g"], stdout: `${NPM_PREFIX_PATH}\r\n` };
const NPM_INSTALL: FakeCheck = { command: "npm", args: ["install", "-g", "vanspod"], exitCode: 0 };
const VANSPOD_READY: FakeCheck = { command: "vanspod", args: ["--version"], stdout: "0.5.12\n" };
const VANSPOD_STEPS: FakeCheck[] = [NPM_PREFIX, NPM_INSTALL, VANSPOD_READY];

/** npm 與 vanspod 的指令，依執行順序。 */
function npmCommands(run: InstallRun): string[] {
  return run.calls.filter((call) => call.op === "Run" && ["npm", "vanspod"].includes(call.command!)).map((call) => [call.command, ...call.args!].join(" "));
}

describe("Host Setup VansPod (npm) install (Seam B)", () => {
  it("installs VansPod with npm in the main window process and verifies it with vanspod --version", windowsOnly, async () => {
    const run = await install({ vanspod: "missing" }, ["vanspod"], VANSPOD_STEPS, { userPath: NPM_PREFIX_PATH });
    assert.equal(run.calls.filter((call) => call.op === "StartElevated").length, 0);
    assert.deepEqual(npmCommands(run), ["npm prefix -g", "npm install -g vanspod", "vanspod --version"]);
    assert.deepEqual(resultOf(run, "vanspod"), { tool: "vanspod", label: "VansPod（npm）", outcome: "succeeded", version: "0.5.12", reason: null, cause: null });
    const ops = run.calls.map((call) => call.op);
    assert.ok(ops.indexOf("RefreshPath") >= 0 && ops.indexOf("RefreshPath") < ops.indexOf("Run"), "reads PATH from the registry before npm");
    assert.match(run.log, /== VansPod（npm） ==\r\n[\s\S]*指令：npm install -g vanspod\r\n結束碼：0\r\n[\s\S]*結果：成功：0\.5\.12/);
  });

  it("installs VansPod after all other items, outside the elevated process", windowsOnly, async () => {
    const run = await install({ git: "missing", node: "missing", pwsh: "missing", gh: "missing", vscode: "missing", uv: "missing", vanspod: "missing" },
      ["vanspod", "uv", "gh", "vscode", "pwsh", "node", "git"], [WINGET_OK, ...MACHINE_READY, VSCODE_SETUP, UV_SCRIPT, CODE_READY, UV_READY, ...VANSPOD_STEPS], { userPath: NPM_PREFIX_PATH });
    const starts = run.calls.filter((call) => call.op === "StartElevated") as (Call & { tools: Tool[] })[];
    assert.deepEqual(starts.map((call) => call.tools), [["git", "node", "pwsh", "gh"]]);
    const commands = run.calls.filter((call) => call.op === "Run").map((call) => [path.win32.basename(call.command!), ...call.args!].join(" "));
    assert.equal(commands.indexOf("npm install -g vanspod"), commands.lastIndexOf("uv --version") + 2, "after the verification of uv, and after npm prefix -g");
    assert.deepEqual(run.events.filter((event) => event.type === "start").map((event) => event.tool), ["git", "node", "pwsh", "gh", "vscode", "uv", "vanspod"]);
    assert.ok(run.results.every((result) => result.outcome === "succeeded"));
  });

  it("does not run npm and records VansPod as failed when Node.js fails in this run", windowsOnly, async () => {
    const failed = await install({ node: "missing", uv: "missing", vanspod: "missing" }, ["node", "uv", "vanspod"],
      [{ command: "winget", exitCode: 1 }, UV_SCRIPT, UV_READY, ...VANSPOD_STEPS]);
    const refused = await install({ node: "missing", vanspod: "missing" }, ["node", "vanspod"], [WINGET_OK, ...NODE_READY, ...VANSPOD_STEPS], { elevation: "refused" });
    for (const run of [failed, refused]) {
      assert.equal(resultOf(run, "node").outcome, "failed");
      assert.deepEqual(resultOf(run, "vanspod"), { tool: "vanspod", label: "VansPod（npm）", outcome: "failed", version: null, reason: "依賴的 Node.js 安裝失敗", cause: "dependency" });
      assert.ok(!npmCommands(run).some((command) => command.startsWith("npm install") || command.startsWith("npm prefix")), "npm is not run");
      assert.match(run.log, /== VansPod（npm） ==\r\n結果：失敗：依賴的 Node\.js 安裝失敗/);
    }
    assert.equal(resultOf(failed, "uv").outcome, "succeeded", "other items go on");
  });

  it("still installs VansPod when the user refuses UAC but Node.js is ready", windowsOnly, async () => {
    const run = await install({ git: "missing", vanspod: "missing" }, ["git", "vanspod"], [WINGET_OK, GIT_READY, ...VANSPOD_STEPS], { elevation: "refused", userPath: NPM_PREFIX_PATH });
    assert.equal(resultOf(run, "git").cause, "elevation");
    assert.equal(resultOf(run, "vanspod").outcome, "succeeded");
    assert.deepEqual(npmCommands(run), ["npm prefix -g", "npm install -g vanspod", "vanspod --version"]);
  });

  it("adds npm prefix -g to the user PATH when it is not there, and keeps the %VAR% entries", windowsOnly, async () => {
    for (const [userPath, written] of [[String.raw`%USERPROFILE%\bin;C:\tools;`, String.raw`%USERPROFILE%\bin;C:\tools;${NPM_PREFIX_PATH}`], ["", NPM_PREFIX_PATH]]) {
      const run = await install({ vanspod: "missing" }, ["vanspod"], VANSPOD_STEPS, { userPath });
      const writes = run.calls.filter((call) => call.op === "WriteUserPath") as (Call & { value: string })[];
      assert.deepEqual(writes.map((call) => call.value), [written], userPath);
      const ops = run.calls.map((call) => (call.op === "Run" ? call.args!.join(" ") : call.op));
      assert.ok(ops.lastIndexOf("RefreshPath") > ops.indexOf("WriteUserPath") && ops.lastIndexOf("RefreshPath") < ops.indexOf("install -g vanspod"), "reads PATH again before npm install");
      assert.match(run.log, /使用者 PATH 加入：/);
      assert.equal(resultOf(run, "vanspod").outcome, "succeeded");
    }
  });

  it("does not add npm prefix -g to the user PATH again when it is there", windowsOnly, async () => {
    const appData = process.env.APPDATA ?? String.raw`C:\Users\student\AppData\Roaming`;
    const cases: [string, string][] = [
      [`C:\\tools;${NPM_PREFIX_PATH.toUpperCase()}\\`, NPM_PREFIX_PATH],
      [String.raw`%APPDATA%\npm;C:\tools`, `${appData}\\npm`],
    ];
    for (const [userPath, prefix] of cases) {
      const run = await install({ vanspod: "missing" }, ["vanspod"],
        [{ command: "npm", args: ["prefix", "-g"], stdout: `npm warn config something\r\n${prefix}\r\n` }, NPM_INSTALL, VANSPOD_READY], { userPath });
      assert.equal(run.calls.filter((call) => call.op === "WriteUserPath").length, 0, userPath);
      assert.equal(resultOf(run, "vanspod").outcome, "succeeded");
    }
  });

  it("records a failure when npm exits with 0 but vanspod --version fails", windowsOnly, async () => {
    const broken = await install({ vanspod: "missing" }, ["vanspod"], [NPM_PREFIX, NPM_INSTALL, { command: "vanspod", args: ["--version"], exitCode: 1 }], { userPath: NPM_PREFIX_PATH });
    assert.deepEqual(resultOf(broken, "vanspod"), { tool: "vanspod", label: "VansPod（npm）", outcome: "failed", version: null,
      reason: "安裝後仍需要修復：vanspod --version 失敗（結束碼 1）", cause: "verify" });
    const missing = await install({ vanspod: "missing" }, ["vanspod"], [NPM_PREFIX, NPM_INSTALL], { userPath: NPM_PREFIX_PATH });
    assert.equal(resultOf(missing, "vanspod").reason, "安裝後仍偵測不到");
  });

  it("stops npm on a timeout or a skip like the other items", windowsOnly, async () => {
    const timedOut = await install({ vanspod: "missing" }, ["vanspod"], [NPM_PREFIX, { ...NPM_INSTALL, exitCode: null, timedOut: true }, VANSPOD_READY], { userPath: NPM_PREFIX_PATH });
    const skipped = await install({ vanspod: "missing" }, ["vanspod"], [NPM_PREFIX, { ...NPM_INSTALL, exitCode: null, skipped: true }, VANSPOD_READY], { userPath: NPM_PREFIX_PATH });
    assert.equal(resultOf(timedOut, "vanspod").cause, "timeout");
    assert.equal(resultOf(skipped, "vanspod").cause, "skipped");
    for (const run of [timedOut, skipped]) assert.deepEqual(npmCommands(run), ["npm prefix -g", "npm install -g vanspod"], "no verification after a stop");
    assert.ok(timedOut.calls.filter((call) => call.command === "npm").every((call) => call.timeoutMs === 20 * 60 * 1000));
  });
});

describe("Host Setup window (Seam B, -Mode view)", () => {
  it("shows the current item while it installs, then the results page with the log button and the terminal reminder", windowsOnly, async () => {
    type Card = { badge: string; detail: string };
    type View = { during: { status: string; skip: string; skipEnabled: boolean; vscode: Card }; after: { status: string; skip: string; openLog: string; cards: Record<Tool, Card> } };
    const view = await runEngine<View>(String.raw`
      $ui = New-HostSetupUi
      $card = { param($tool) @{ badge = $ui.Cards[$tool].BadgeText.Text; detail = $ui.Cards[$tool].Detail.Text } }
      $ui.Phase = 'install'
      $ui.SkipButton.Visibility = 'Visible'
      Receive-HostSetupEvent $ui @{ type = 'start'; tool = 'vscode' }
      Receive-HostSetupEvent $ui @{ type = 'downloadProgress'; tool = 'vscode'; received = 512; total = 1024 }
      $during = @{ status = $ui.StatusText.Text; skip = [string]$ui.SkipButton.Visibility; skipEnabled = $ui.SkipButton.IsEnabled; vscode = (& $card 'vscode') }
      $system = New-FakeSystem @() $null
      $session = New-HostSetupSession -System $system
      $results = Invoke-HostSetupInstall -System $system -Session $session -Items $data.items -Tools @('vscode', 'uv') -Report { param($e) Receive-HostSetupEvent $ui $e }
      $cards = @{}
      foreach ($tool in $ui.Cards.Keys) { $cards[$tool] = & $card $tool }
      @{ during = $during; after = @{ status = $ui.StatusText.Text; skip = [string]$ui.SkipButton.Visibility; openLog = [string]$ui.OpenLogButton.Visibility; cards = $cards } }
    `, { items: detected({ vscode: "missing", uv: "missing", vanspod: "missing" }) }, HOST_SETUP_CMD, "view");
    assert.match(view.during.status, /正在安裝 VS Code/);
    assert.equal(view.during.skip, "Visible");
    assert.equal(view.during.skipEnabled, true);
    assert.equal(view.during.vscode.badge, "下載中 50%");

    assert.match(view.after.status, /有 2 個項目失敗/);
    assert.match(view.after.status, /重新開啟/);
    assert.equal(view.after.skip, "Collapsed");
    assert.equal(view.after.openLog, "Visible");
    assert.equal(view.after.cards.vscode.badge, "失敗");
    assert.equal(view.after.cards.uv.detail, "安裝命令無法啟動。");
    assert.equal(view.after.cards.git.badge, "已就緒");
    assert.equal(view.after.cards.vanspod.badge, "未安裝");
  });
});

describe("Host Setup window shows the winget fallback (Seam B, -Mode view)", () => {
  it("shows the winget progress, and keeps the reason for the official downloads on the screen until the results page", windowsOnly, async () => {
    const view = await runEngine<{ progress: string; reason: string; during: string; after: string }>(String.raw`
      $ui = New-HostSetupUi
      $ui.Phase = 'install'
      Receive-HostSetupEvent $ui @{ type = 'notice'; message = '正在安裝 winget：下載 40%' }
      $progress = $ui.StatusText.Text
      $system = New-FakeSystem $data.checks $data.options
      $session = New-HostSetupSession -System $system
      $events = New-Object System.Collections.ArrayList
      [void](Invoke-HostSetupInstall -System $system -Session $session -Items $data.items -Tools @('git') -Report {
        param($e)
        Receive-HostSetupEvent $ui $e
        if ($e.type -eq 'notice') { $script:reason = $ui.StatusText.Text }
        if ($e.type -eq 'installing') { $script:during = $ui.StatusText.Text }
      })
      @{ progress = $progress; reason = $script:reason; during = $script:during; after = $ui.StatusText.Text }
    `, { items: detected({ git: "missing" }), checks: [...OFFICIAL_SETUPS, GIT_READY], options: { ...NO_WINGET, windowsBuild: 17134 } }, HOST_SETUP_CMD, "view");
    assert.equal(view.progress, "正在安裝 winget：下載 40%");
    assert.match(view.reason, /Windows 版本太舊（build 17134）.*改從官方網站下載/);
    assert.match(view.during, /正在安裝 Git/);
    assert.match(view.during, /。\nWindows 版本太舊（build 17134）/);
    assert.doesNotMatch(view.during, /\\/);
    assert.match(view.after, /安裝完成/);
    assert.match(view.after, /\nWindows 版本太舊（build 17134）/);
    assert.doesNotMatch(view.after, /\\/);
  });
});

describe("Host Setup .cmd file", () => {
  const bytes = readFileSync(HOST_SETUP_CMD);
  const text = bytes.toString("utf8");

  it("has an ASCII file name, no BOM, and CRLF line ends", () => {
    assert.match(path.basename(HOST_SETUP_CMD), /^[\x20-\x7e]+$/);
    assert.notDeepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    assert.equal(text.split("\n").length, text.split("\r\n").length, "every line ends with CRLF");
  });

  it("has only ASCII in the batch part above the marker", () => {
    const batch = text.slice(0, text.search(/^#==POWERSHELL==\r?$/m));
    assert.ok(batch.length > 0);
    assert.match(batch, /^[\x00-\x7f]*$/);
  });

  it("starts through cmd.exe from a folder with Chinese, spaces and quotes, without a change to the execution policy", windowsOnly, async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "學生 O'Neil! & x "));
    const copy = path.join(folder, path.basename(HOST_SETUP_CMD));
    fs.copyFileSync(HOST_SETUP_CMD, copy);
    try {
      const { stdout } = await promisify(execFile)(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `""${copy}" -Mode test"`],
        { encoding: "utf8", windowsHide: true, windowsVerbatimArguments: true, timeout: 60_000 });
      assert.equal(stdout.trim(), "");
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });
});

const WINGET_EXE = String.raw`C:\Users\學生 O'Neil\AppData\Local\Microsoft\WindowsApps\winget.exe`;
const WINGET_RELEASE = "https://github.com/microsoft/winget-cli/releases/latest/download/";


const MSFT_SUBJECT = "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US";
const OFFICIAL_SIGNATURES: Record<string, Signature> = {
  "Git-2.47.1-64-bit.exe": { status: "Valid", subject: "CN=Johannes Schindelin, O=Johannes Schindelin, L=Bruehl, C=DE" },
  "Git-2.47.1-arm64.exe": { status: "Valid", subject: "CN=Johannes Schindelin, O=Johannes Schindelin, L=Bruehl, C=DE" },
  "node-v26.15.0-x64.msi": { status: "Valid", subject: "CN=OpenJS Foundation, O=OpenJS Foundation, L=San Francisco, S=California, C=US" },
  "node-v26.15.0-arm64.msi": { status: "Valid", subject: "CN=OpenJS Foundation, O=OpenJS Foundation, L=San Francisco, S=California, C=US" },
  "gh_2.106.1_windows_amd64.msi": { status: "Valid", subject: 'CN="GitHub, Inc.", O="GitHub, Inc.", L=San Francisco, S=California, C=US' },
  "gh_2.106.1_windows_arm64.msi": { status: "Valid", subject: 'CN="GitHub, Inc.", O="GitHub, Inc.", L=San Francisco, S=California, C=US' },
};
const asset = (name: string) => ({ name, browser_download_url: `https://example.test/download/${name}` });
const OFFICIAL_JSON = {
  "https://api.github.com/repos/git-for-windows/git/releases/latest": { value: { assets: ["Git-2.47.1-32-bit.exe", "PortableGit-2.47.1-64-bit.7z.exe", "Git-2.47.1-64-bit.tar.bz2", "Git-2.47.1-arm64.exe", "Git-2.47.1-64-bit.exe"].map(asset) } },
  "https://nodejs.org/dist/index.json": { value: [{ version: "v27.1.0", lts: false }, { version: "v26.15.0", lts: "Lithium" }, { version: "v24.11.1", lts: "Krypton" }] },
  "https://api.github.com/repos/PowerShell/PowerShell/releases/latest": { value: { assets: ["PowerShell-7.5.4-win-x86.msi", "PowerShell-7.5.4-win-x64.zip", "PowerShell-7.5.4-win-arm64.msi", "PowerShell-7.5.4-win-x64.msi"].map(asset) } },
  "https://api.github.com/repos/cli/cli/releases/latest": { value: { assets: ["gh_2.106.1_windows_386.msi", "gh_2.106.1_windows_amd64.zip", "gh_2.106.1_windows_arm64.msi", "gh_2.106.1_windows_amd64.msi"].map(asset) } },
};
const NO_WINGET: InstallOptions = { commandPaths: { winget: [null] }, json: OFFICIAL_JSON, signatures: OFFICIAL_SIGNATURES };
const OFFICIAL_SETUPS: FakeCheck[] = [{ command: "Git-2.47.1-64-bit.exe" }, { command: "Git-2.47.1-arm64.exe" }, { command: "msiexec" }];

/** 官方安裝檔的執行：安裝檔的檔名，msiexec 加上 MSI 的檔名。 */
function officialSetups(run: InstallRun): string[] {
  return run.calls.filter((call) => call.op === "Run" && /\.exe$|^msiexec$/.test(call.command!))
    .map((call) => (call.command === "msiexec" ? `msiexec ${path.win32.basename(call.args![1])}` : path.win32.basename(call.command!)));
}

describe("Host Setup winget bootstrap and official downloads (Seam B)", () => {
  it("asks for UAC first, installs winget in the main window without UAC when it is missing, then installs the machine tools with winget", windowsOnly, async () => {
    const run = await install({ git: "missing", gh: "missing" }, ["git", "gh"], [WINGET_OK, GIT_READY, GH_READY], { commandPaths: { winget: [null, WINGET_EXE] } });
    const ops = run.calls.map((call) => call.op);
    assert.ok(ops.indexOf("StartElevated") >= 0 && ops.indexOf("StartElevated") < ops.indexOf("Download"), "UAC right after 「安裝」, before the winget download");
    const signal = run.calls.findIndex((call) => call.op === "WriteText" && call.path === path.win32.join(FAKE_TEMP, `${SESSION}.winget`));
    assert.ok(ops.indexOf("AddAppx") >= 0 && signal > ops.indexOf("AddAppx"), "the main window tells the elevated process when winget is ready");
    assert.equal((run.calls[signal] as Call & { text: string }).text, "ready");
    assert.ok(signal < run.calls.findIndex((call) => call.op === "Run" && call.command === "winget"), "the elevated process waits for winget");
    const downloads = run.calls.filter((call) => call.op === "Download").map((call) => call.url);
    assert.deepEqual(downloads, [WINGET_RELEASE + "DesktopAppInstaller_Dependencies.zip", WINGET_RELEASE + "Microsoft.DesktopAppInstaller_8wekyb3d8bbwe.msixbundle"]);
    const folder = path.win32.join(FAKE_TEMP, SESSION, "winget");
    const add = run.calls.find((call) => call.op === "AddAppx") as Call & { dependencies: string[] };
    assert.equal(add.path, path.win32.join(folder, "Microsoft.DesktopAppInstaller_8wekyb3d8bbwe.msixbundle"));
    assert.equal(add.dependencies.length, 3);
    assert.ok(add.dependencies.every((file) => file.startsWith(path.win32.join(folder, "Dependencies", "x64") + "\\")), add.dependencies.join());
    const signed = run.calls.filter((call) => call.op === "Signature" && ops.indexOf("AddAppx") > run.calls.indexOf(call)).map((call) => path.win32.basename(call.path!));
    assert.equal(signed.length, 4, "the bundle and the three x64 dependencies");
    assert.deepEqual(installCommands(run), ["winget Git.Git", "winget GitHub.cli"]);
    assert.equal(resultOf(run, "git").outcome, "succeeded");
    assert.equal(resultOf(run, "gh").outcome, "succeeded");
    assert.match(run.log, /== winget ==/);
  });

  it("does not install winget when it is already there or when no machine tool is chosen", windowsOnly, async () => {
    const present = await install({ git: "missing" }, ["git"], [WINGET_OK, GIT_READY]);
    const userOnly = await install({ uv: "missing" }, ["uv"], [UV_SCRIPT, UV_READY], { commandPaths: { winget: [null] } });
    for (const run of [present, userOnly]) {
      assert.equal(run.calls.filter((call) => call.op === "AddAppx" || call.op === "Download").length, 0);
    }
  });
  it("does not install winget on a Windows build before 17763, shows the reason, and downloads the four tools from their official sites", windowsOnly, async () => {
    const run = await install({ git: "missing", node: "missing", pwsh: "missing", gh: "missing" }, ["git", "node", "pwsh", "gh"],
      [...OFFICIAL_SETUPS, ...MACHINE_READY], { ...NO_WINGET, windowsBuild: 17134, signatures: { ...OFFICIAL_SIGNATURES } });
    assert.equal(run.calls.filter((call) => call.op === "AddAppx").length, 0);
    assert.ok(run.calls.every((call) => !(call.url ?? "").includes("winget-cli")), "no winget download");
    const notice = run.events.find((event) => event.type === "notice" && event.keep) as Record<string, unknown>;
    assert.match(String(notice.message), /Windows 版本太舊（build 17134）/);
    assert.match(String(notice.message), /改從官方網站下載/);
    assert.match(run.log, /Windows 版本太舊/);
    const signal = run.calls.find((call) => call.op === "WriteText" && call.path === path.win32.join(FAKE_TEMP, `${SESSION}.winget`)) as Call & { text: string };
    assert.match(signal.text, /^unavailable: Windows 版本太舊（build 17134）/);
    assert.deepEqual(run.calls.filter((call) => call.op === "Download").map((call) => call.url), [
      "https://example.test/download/Git-2.47.1-64-bit.exe",
      "https://nodejs.org/dist/v26.15.0/node-v26.15.0-x64.msi",
      "https://example.test/download/PowerShell-7.5.4-win-x64.msi",
      "https://example.test/download/gh_2.106.1_windows_amd64.msi",
    ]);
    assert.deepEqual(officialSetups(run), ["Git-2.47.1-64-bit.exe", "msiexec node-v26.15.0-x64.msi", "msiexec PowerShell-7.5.4-win-x64.msi", "msiexec gh_2.106.1_windows_amd64.msi"]);
    const folder = path.win32.join(FAKE_TEMP, SESSION);
    const runOf = (name: string) => run.calls.find((call) => call.op === "Run" && (path.win32.basename(call.command!) === name || call.args?.[1]?.endsWith(name)))!;
    assert.deepEqual(runOf("Git-2.47.1-64-bit.exe").args, ["/VERYSILENT", "/NORESTART", "/NOCANCEL", "/SP-", "/SUPPRESSMSGBOXES", "/LOG=" + path.win32.join(folder, "Git-2.47.1-64-bit.log")]);
    assert.deepEqual(runOf("node-v26.15.0-x64.msi").args, ["/i", path.win32.join(folder, "node-v26.15.0-x64.msi"), "/qn", "/norestart", "/L*v", path.win32.join(folder, "node-v26.15.0-x64.log")]);
    assert.deepEqual(runOf("PowerShell-7.5.4-win-x64.msi").args, ["/i", path.win32.join(folder, "PowerShell-7.5.4-win-x64.msi"), "/qn", "/norestart", "ADD_PATH=1", "/L*v", path.win32.join(folder, "PowerShell-7.5.4-win-x64.log")]);
    assert.deepEqual(run.results.slice(0, 4).map((result) => [result.tool, result.outcome]), [["git", "succeeded"], ["node", "succeeded"], ["pwsh", "succeeded"], ["gh", "succeeded"]]);
    assert.ok(run.calls.filter((call) => call.op === "Download").every((call) => call.timeoutMs === 20 * 60 * 1000));
  });
  it("downloads Git from the official site when the winget install fails, and shows why", windowsOnly, async () => {
    const failures: { name: string; options: InstallOptions; reason: RegExp }[] = [
      { name: "Add-AppxPackage", options: { appx: "fail" }, reason: /winget 安裝失敗：Add-AppxPackage 失敗：部署失敗/ },
      { name: "download", options: { downloads: [{ status: 404 }] }, reason: /winget 安裝失敗：下載失敗/ },
      { name: "signature", options: { signatures: { ...OFFICIAL_SIGNATURES, "Microsoft.DesktopAppInstaller_8wekyb3d8bbwe.msixbundle": { status: "HashMismatch", subject: MSFT_SUBJECT } } }, reason: /winget 安裝失敗：安裝檔簽章驗證失敗（HashMismatch/ },
      { name: "still missing", options: {}, reason: /winget 安裝失敗：安裝後仍找不到 winget/ },
    ];
    for (const failure of failures) {
      const run = await install({ git: "missing" }, ["git"], [...OFFICIAL_SETUPS, GIT_READY], { ...NO_WINGET, ...failure.options });
      const notice = run.events.find((event) => event.type === "notice" && event.keep) as Record<string, unknown>;
      assert.match(String(notice?.message), failure.reason, failure.name);
      assert.deepEqual(officialSetups(run), ["Git-2.47.1-64-bit.exe"], failure.name);
      assert.equal(resultOf(run, "git").outcome, "succeeded", failure.name);
      assert.equal(installCommands(run).length, 0, failure.name);
    }
    const unsigned = await install({ git: "missing" }, ["git"], [...OFFICIAL_SETUPS, GIT_READY],
      { ...NO_WINGET, signatures: { ...OFFICIAL_SIGNATURES, "Microsoft.DesktopAppInstaller_8wekyb3d8bbwe.msixbundle": { status: "HashMismatch", subject: MSFT_SUBJECT } } });
    assert.equal(unsigned.calls.filter((call) => call.op === "AddAppx").length, 0, "an unsigned package is never added");
  });

  it("downloads from the official site when the elevated account does not find winget", windowsOnly, async () => {
    const run = await install({ gh: "missing" }, ["gh"], [WINGET_OK, ...OFFICIAL_SETUPS, GH_READY], { ...NO_WINGET, commandPaths: { winget: [WINGET_EXE, null] } });
    assert.equal(run.calls.filter((call) => call.op === "AddAppx").length, 0, "the main window has winget");
    assert.equal(installCommands(run).length, 0);
    assert.deepEqual(officialSetups(run), ["msiexec gh_2.106.1_windows_amd64.msi"]);
    assert.equal(resultOf(run, "gh").outcome, "succeeded");
    assert.match(run.log, /== GitHub CLI ==\r\n找不到 winget，改從官方網站下載/);
  });

  it("does not run an official installer when the signature is not valid or the publisher is not the expected one", windowsOnly, async () => {
    const wrong: Record<string, Signature> = {
      "gh_2.106.1_windows_amd64.msi": { status: "Valid", subject: MSFT_SUBJECT },
      "Git-2.47.1-64-bit.exe": { status: "NotSigned", subject: "" },
      "node-v26.15.0-x64.msi": { status: "Valid", subject: "CN=OpenJS Foundation Evil, O=OpenJS Foundation Evil, C=US" },
    };
    const run = await install({ git: "missing", node: "missing", gh: "missing" }, ["git", "node", "gh"], [...OFFICIAL_SETUPS, ...MACHINE_READY],
      { ...NO_WINGET, windowsBuild: 10586, signatures: wrong });
    assert.deepEqual(officialSetups(run), []);
    for (const tool of ["git", "node", "gh"] as Tool[]) {
      assert.equal(resultOf(run, tool).outcome, "failed", tool);
      assert.equal(resultOf(run, tool).cause, "signature", tool);
    }
    assert.equal(resultOf(run, "gh").reason, `安裝檔簽章驗證失敗（Valid，簽署者 ${MSFT_SUBJECT}），為了安全不執行`);
    assert.equal(resultOf(run, "git").reason, "安裝檔簽章驗證失敗（NotSigned），為了安全不執行");
    assert.deepEqual(run.calls.filter((call) => call.op === "RemoveFile" && /\.(exe|msi)$/.test(call.path!)).map((call) => path.win32.basename(call.path!)),
      ["Git-2.47.1-64-bit.exe", "node-v26.15.0-x64.msi", "gh_2.106.1_windows_amd64.msi"]);
  });

  it("retries only a temporary error of an official download, at most three times", windowsOnly, async () => {
    const old = { ...NO_WINGET, windowsBuild: 10586 };
    const temporary = await install({ git: "missing" }, ["git"], [...OFFICIAL_SETUPS, GIT_READY], { ...old, downloads: [{ status: 503 }, { error: "連線中斷" }] });
    assert.equal(temporary.calls.filter((call) => call.op === "Download").length, 3);
    assert.equal(resultOf(temporary, "git").outcome, "succeeded");
    assert.ok(temporary.events.some((event) => event.type === "downloadProgress" && event.tool === "git"), "progress");
    const always = await install({ git: "missing" }, ["git"], [...OFFICIAL_SETUPS, GIT_READY], { ...old, downloads: [{ status: 502 }, { status: 408 }, { error: "連線中斷" }] });
    assert.deepEqual([resultOf(always, "git").cause, resultOf(always, "git").reason], ["download", "下載失敗：連線中斷（已嘗試 3 次）"]);
    assert.deepEqual(officialSetups(always), []);
    const notFound = await install({ git: "missing" }, ["git"], [...OFFICIAL_SETUPS, GIT_READY], { ...old, downloads: [{ status: 404 }] });
    assert.equal(notFound.calls.filter((call) => call.op === "Download").length, 1);
    assert.equal(resultOf(notFound, "git").reason, "下載失敗：下載失敗（HTTP 404）（已嘗試 1 次）");
  });

  it("records a failure when the latest version cannot be found", windowsOnly, async () => {
    const json = { ...OFFICIAL_JSON, "https://api.github.com/repos/cli/cli/releases/latest": { status: 403 }, "https://nodejs.org/dist/index.json": { value: [{ version: "v27.1.0", lts: false }] },
      "https://api.github.com/repos/git-for-windows/git/releases/latest": { error: "無法解析名稱" } };
    const run = await install({ git: "missing", node: "missing", gh: "missing" }, ["git", "node", "gh"], [...OFFICIAL_SETUPS, ...MACHINE_READY], { ...NO_WINGET, windowsBuild: 10586, json });
    assert.equal(resultOf(run, "git").reason, "查詢 Git 最新版本失敗：無法解析名稱，請稍後再試");
    assert.equal(resultOf(run, "node").reason, "找不到 Node.js 的 x64 安裝檔，請稍後再試");
    assert.equal(resultOf(run, "gh").reason, "查詢 GitHub CLI 最新版本失敗：GitHub 查詢次數已達上限（同一個網路每小時 60 次），請稍後再試");
    assert.equal(run.calls.filter((call) => call.op === "Download").length, 0);
  });

  it("installs the ARM64 winget packages and downloads the ARM64 installers on an ARM64 computer", windowsOnly, async () => {
    const bootstrap = await install({ git: "missing" }, ["git"], [WINGET_OK, GIT_READY], { ...NO_WINGET, architecture: "ARM64", commandPaths: { winget: [null, WINGET_EXE] } });
    const add = bootstrap.calls.find((call) => call.op === "AddAppx") as Call & { dependencies: string[] };
    assert.ok(add.dependencies.length === 3 && add.dependencies.every((file) => file.includes("\\arm64\\") && file.endsWith("_arm64.appx")), add.dependencies.join());
    const run = await install({ git: "missing", node: "missing", pwsh: "missing", gh: "missing" }, ["git", "node", "pwsh", "gh"], [...OFFICIAL_SETUPS, ...MACHINE_READY],
      { ...NO_WINGET, windowsBuild: 10586, architecture: "ARM64" });
    assert.deepEqual(officialSetups(run), ["Git-2.47.1-arm64.exe", "msiexec node-v26.15.0-arm64.msi", "msiexec PowerShell-7.5.4-win-arm64.msi", "msiexec gh_2.106.1_windows_arm64.msi"]);
    assert.equal(run.calls.find((call) => call.op === "Download" && call.url!.includes("nodejs"))!.url, "https://nodejs.org/dist/v26.15.0/node-v26.15.0-arm64.msi");
  });
});

type ElevatedRun = { calls: Call[]; sleptMs: number; checks: number; events: Record<string, unknown>[]; log: string };

/** 直接執行提權程序的引擎（假 system）。signal 是主畫面寫進 winget 檔案的內容（null：一直沒寫）。 */
async function elevatedInstall(tools: Tool[], checks: FakeCheck[], signal: string | null, options: InstallOptions & { mainProcess?: boolean[] } = {}): Promise<ElevatedRun> {
  const run = await runEngine<Omit<ElevatedRun, "events"> & { state: string }>(String.raw`
    $system = New-FakeSystem $data.checks $data.options
    $base = Join-Path (& $system.TempFolder) 'VansPod-HostSetup-20261210-093000'
    $request = @{ Tools = @($data.tools); StatePath = $base + '.state'; SkipPath = $base + '.skip'; WingetPath = $base + '.winget'; LogPath = $base + '.log'; DownloadFolder = $base; MainProcessId = 4242 }
    if ($data.signal) { & $system.WriteText $request.WingetPath $data.signal }
    Invoke-HostSetupElevatedInstall -System $system -Request $request
    $sleeps = @($system.Calls | Where-Object { $_.op -eq 'Sleep' })
    @{ calls = @($system.Calls | Where-Object { $_.op -ne 'Sleep' -and $_.op -ne 'ProcessExists' }); sleptMs = [int](($sleeps | ForEach-Object { $_.ms } | Measure-Object -Sum).Sum)
       checks = @($system.Calls | Where-Object { $_.op -eq 'ProcessExists' -and $_.id -eq 4242 }).Count; state = [string]$system.Files[$request.StatePath]; log = [string]$system.Files[$request.LogPath] }
  `, { tools, checks, signal, options });
  const { state, ...rest } = run;
  return { ...rest, events: state.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>) };
}

describe("Host Setup elevated process and the main window (Seam B)", () => {
  it("finishes the current item and starts no later tool when the main window closes, and names the tools it did not install", windowsOnly, async () => {
    const run = await elevatedInstall(["git", "node", "pwsh"], [WINGET_OK, GIT_READY], "ready", { mainProcess: [true, false] });
    assert.deepEqual(installCommands(run as unknown as InstallRun), ["winget Git.Git"]);
    assert.deepEqual(run.events.map((event) => [event.type, event.tool ?? null]), [
      ["start", "git"], ["installing", "git"], ["verifying", "git"], ["result", "git"], ["elevatedFailed", null],
    ]);
    assert.equal(run.events[3].outcome, "succeeded");
    assert.equal(run.events[4].message, "主畫面已關閉，沒有安裝：Node.js、PowerShell 7");
    assert.match(run.log, /結果：成功：git version[^\n]*\r\n\r\n主畫面已關閉，沒有安裝：Node\.js、PowerShell 7\r\n$/);
  });

  it("installs nothing when the main window closes while it prepares winget", windowsOnly, async () => {
    const run = await elevatedInstall(["git", "gh"], [WINGET_OK, GIT_READY, GH_READY], null, { mainProcess: [true, true, false] });
    assert.equal(run.calls.filter((call) => call.op === "Run").length, 0);
    assert.equal(run.checks, 3);
    assert.equal(run.sleptMs, 500, "it checks again after each wait");
    assert.deepEqual(run.events, [{ type: "elevatedFailed", message: "主畫面已關閉，沒有安裝：Git、GitHub CLI" }]);
  });

  it("waits at most 25 minutes for the winget preparation, then downloads from the official site even when it finds winget", windowsOnly, async () => {
    const run = await elevatedInstall(["git"], [...OFFICIAL_SETUPS, GIT_READY], null, { json: OFFICIAL_JSON, signatures: OFFICIAL_SIGNATURES });
    assert.equal(run.sleptMs, 25 * 60 * 1000);
    assert.equal(installCommands(run as unknown as InstallRun).length, 0);
    assert.deepEqual(officialSetups(run as unknown as InstallRun), ["Git-2.47.1-64-bit.exe"]);
    assert.equal(run.events.find((event) => event.type === "result")!.outcome, "succeeded");
    assert.equal(run.events.at(-1)!.type, "elevatedFinished");
    assert.match(run.log, /等候主畫面準備 winget 超過 25 分鐘，改從官方網站下載\r\n\r\n== Git ==\r\n不使用 winget，改從官方網站下載/);
  });
});

/** 共用 winget 案例（ADR-0018）：Environment Install 的 TypeScript 測試讀同一份檔。引擎沿用 windowsBuild、downloads、appx 的注入。 */
describe("Host Setup shared winget preparation cases (Seam B)", () => {
  const bundle = "Microsoft.DesktopAppInstaller_8wekyb3d8bbwe.msixbundle";
  const optionsOf = (item: WingetCase): InstallOptions => ({
    ...NO_WINGET,
    windowsBuild: item.build,
    // FindCommand 依呼叫次數回答，所以只有準備 winget 成功的案例，才讓第二次呼叫找到 winget。
    // 準備失敗時，提權程序的偵測（第二次呼叫）也找不到 winget，與真實系統相同。
    commandPaths: { winget: item.wingetAfterInstall && item.expected.prepared ? [null, WINGET_EXE] : [null] },
    signatures: { ...OFFICIAL_SIGNATURES, [bundle]: item.bundleSignature },
    ...(item.download === "fail" ? { downloads: [{ status: 404 }] } : {}),
    ...(item.install === "fail" ? { appx: "fail" as const } : {}),
  });

  for (const item of loadWingetCases()) {
    it(item.name, windowsOnly, async () => {
      const run = await install({ git: "missing" }, ["git"], [WINGET_OK, ...OFFICIAL_SETUPS, GIT_READY], optionsOf(item));
      assert.equal(resultOf(run, "git").outcome, "succeeded");
      assert.deepEqual(installCommands(run), item.expected.prepared ? ["winget Git.Git"] : []);
      assert.deepEqual(officialSetups(run), item.expected.prepared ? [] : ["Git-2.47.1-64-bit.exe"]);
      const signal = run.calls.find((call) => call.op === "WriteText" && call.path === path.win32.join(FAKE_TEMP, `${SESSION}.winget`)) as Call & { text: string };
      assert.equal(signal.text.startsWith("ready"), item.expected.prepared, signal.text);
      if (item.expected.reasonKeyword !== undefined) {
        assert.ok(signal.text.includes(item.expected.reasonKeyword), `信號「${signal.text}」應包含「${item.expected.reasonKeyword}」`);
      }
    });
  }
});
