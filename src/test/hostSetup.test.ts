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

type Tool = "git" | "node" | "pwsh" | "gh" | "vscode" | "uv" | "vanspod";
type Readiness = { readiness: "ready" | "needsRepair" | "missing"; version?: string | null; reason?: string | null };
type ReadinessCase = { name: string; tool: Tool; checks: FakeCheck[]; expected: { state: Readiness["readiness"]; version?: string; reasonKeyword?: string } };

const READINESS_CASES = path.join(__dirname, "../../src/test/fixtures/environment-readiness-cases.json");

describe("Host Setup Environment Tool Readiness (Seam B)", () => {
  const { cases } = JSON.parse(readFileSync(READINESS_CASES, "utf8")) as { cases: ReadinessCase[] };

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
    assert.equal(path.resolve(result.temp).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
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
type InstallOptions = { downloads?: DownloadOutcome[]; signature?: { status: string; subject: string }; architecture?: string };
type InstallRun = { results: InstallResult[]; calls: Call[]; events: (ProgressEvent & Record<string, unknown>)[]; log: string; logPath: string };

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
    @{ results = @($results); calls = @($system.Calls); events = @($events); log = [string]$system.Files[$session.LogPath]; logPath = $session.LogPath }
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
