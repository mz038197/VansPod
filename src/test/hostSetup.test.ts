import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs, { readFileSync } from "node:fs";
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

type RunResult = { ExitCode: number | null; Output: string; NotFound: boolean; TimedOut: boolean };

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
