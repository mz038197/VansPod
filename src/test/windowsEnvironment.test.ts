import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  createWindowsEnvironment,
  DownloadHttpError,
  type EnvironmentSystem,
  type RunOptions,
  type RunResult,
} from "../windowsEnvironment";
import { loadReadinessCases, type Tool } from "./readinessCases";

type Reply = Partial<RunResult>;
type Call = { command: string; args: string[]; options: RunOptions };

/** 假的系統動作：依「指令 + 參數」回覆，記下每次呼叫；overrides 換掉下載、簽章等其他動作。 */
function fakeSystem(replies: Record<string, Reply | ((call: Call) => Reply | Promise<Reply>)>, overrides: Partial<EnvironmentSystem> = {}) {
  const calls: Call[] = [];
  const opened: string[] = [];
  const system: EnvironmentSystem = {
    async run(command, args, options = {}) {
      const call = { command, args, options };
      calls.push(call);
      const key = [command, ...args].join(" ");
      const reply = replies[key] ?? replies[command] ?? { notFound: true };
      const result = typeof reply === "function" ? await reply(call) : reply;
      return { exitCode: 0, output: "", notFound: false, timedOut: false, aborted: false, ...result };
    },
    async download() { throw new Error("not used"); },
    async signature() { throw new Error("not used"); },
    async fetchJson() { throw new Error("not used"); },
    async wingetAvailable() { return true; },
    async windowsBuild() { return 19045; },
    async installWingetPackage() { throw new Error("not used"); },
    async openFolder(folder) { opened.push(folder); },
    async start() {},
    ...overrides,
  };
  return { system, calls, opened };
}

const MICROSOFT = { status: "Valid", subject: "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US" };
const X64 = { PROCESSOR_ARCHITECTURE: "AMD64" };
const VSCODE_READY: Reply = { output: "1.105.1\nabc\nx64\n" };

/** 路徑含中文、空白、驚嘆號、單引號的管理資料夾。 */
function weirdRoot(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "學生 O'Neil! "));
}

async function exists(file: string): Promise<boolean> {
  return fs.stat(file).then(() => true, () => false);
}

/** 假的下載：每次呼叫依序取一個結果；"ok" 寫出檔案並回報進度。 */
function fakeDownloads(outcomes: Array<"ok" | Error | ((destination: string, signal?: AbortSignal) => Promise<void>)> = ["ok"]) {
  const downloads: Array<{ url: string; destination: string }> = [];
  const download: EnvironmentSystem["download"] = async (url, destination, options = {}) => {
    downloads.push({ url, destination });
    const outcome = outcomes[Math.min(downloads.length - 1, outcomes.length - 1)];
    if (outcome instanceof Error) throw outcome;
    if (typeof outcome === "function") return outcome(destination, options.signal);
    await fs.writeFile(destination, "MZ installer");
    options.onProgress?.(512, 1024);
    options.onProgress?.(1024, 1024);
  };
  return { downloads, download };
}

describe("Windows Environment Tool Readiness", () => {
  it("is ready when the version check exits 0 with the tool's version format", async () => {
    const { system } = fakeSystem({ "uv --version": { output: "uv 0.5.1 (abc 2024-10-01)\r\n" } });
    const environment = createWindowsEnvironment(system);
    assert.deepEqual(await environment.probe("uv"), { readiness: "ready", version: "uv 0.5.1 (abc 2024-10-01)" });
  });

  it("is missing when the command cannot be found", async () => {
    const { system } = fakeSystem({});
    const result = await createWindowsEnvironment(system).probe("git");
    assert.equal(result.readiness, "missing");
    assert.match(result.reason ?? "", /找不到 git/);
  });

  it("needs repair when the version check exits non-zero, even if it prints a version", async () => {
    const { system } = fakeSystem({ "uv --version": { exitCode: 1, output: "uv 1.2.3\n" } });
    const result = await createWindowsEnvironment(system).probe("uv");
    assert.equal(result.readiness, "needsRepair");
    assert.match(result.reason ?? "", /結束碼 1/);
  });

  it("needs repair when the version check exits 0 but prints an error instead of a version", async () => {
    const { system } = fakeSystem({ "pwsh --version": { output: "ERROR: startup failed 7.4.1\n" } });
    const result = await createWindowsEnvironment(system).probe("pwsh");
    assert.equal(result.readiness, "needsRepair");
    assert.equal(result.version, undefined);
  });

  it("limits every version check to 15 seconds and treats a hung check as needing repair", async () => {
    const { system, calls } = fakeSystem({ "git --version": { timedOut: true, exitCode: undefined, output: "git version 2.47.0\n" } });
    const result = await createWindowsEnvironment(system).probe("git");
    assert.equal(calls[0]?.options.timeoutMs, 15_000);
    assert.equal(result.readiness, "needsRepair");
    assert.match(result.reason ?? "", /超過 15 秒/);
  });

  it("accepts healthy LTS Node.js with a working npm", async () => {
    const { system, calls } = fakeSystem({
      "node --version": { output: "v24.1.0\n" },
      "node -p Boolean(process.release.lts)": { output: "true\n" },
      "npm --version": { output: "11.1.0\n" },
    });
    assert.deepEqual(await createWindowsEnvironment(system).probe("node"), { readiness: "ready", version: "v24.1.0" });
    assert.ok(calls.every((call) => call.options.timeoutMs === 15_000));
  });

  it("needs repair when Node.js is not an LTS release", async () => {
    const { system } = fakeSystem({
      "node --version": { output: "v25.0.0\n" },
      "node -p Boolean(process.release.lts)": { output: "false\n" },
      "npm --version": { output: "11.1.0\n" },
    });
    const result = await createWindowsEnvironment(system).probe("node");
    assert.equal(result.readiness, "needsRepair");
    assert.match(result.reason ?? "", /LTS/);
  });

  it("needs repair when npm is broken or missing", async () => {
    for (const npm of [{ exitCode: 1, output: "npm ERR! cannot find module\n" }, { output: "Error: 11.1.0\n" }, { notFound: true }]) {
      const { system } = fakeSystem({
        "node --version": { output: "v24.1.0\n" },
        "node -p Boolean(process.release.lts)": { output: "true\n" },
        "npm --version": npm,
      });
      const result = await createWindowsEnvironment(system).probe("node");
      assert.equal(result.readiness, "needsRepair", JSON.stringify(npm));
      assert.match(result.reason ?? "", /npm/);
    }
  });

  it("needs repair when an LTS Node.js is older than the version VansPod needs, and names that version", async () => {
    const { system } = fakeSystem({
      "node --version": { output: "v22.11.0\n" },
      "node -p Boolean(process.release.lts)": { output: "true\n" },
      "npm --version": { output: "10.9.0\n" },
    });
    const result = await createWindowsEnvironment(system).probe("node");
    assert.equal(result.readiness, "needsRepair");
    assert.equal(result.version, "v22.11.0");
    assert.match(result.reason ?? "", /24/);
  });

  it("takes the minimum Node.js version from VansPod's engines.node", async () => {
    const node = (version: string) => fakeSystem({
      "node --version": { output: `${version}\n` },
      "node -p Boolean(process.release.lts)": { output: "true\n" },
      "npm --version": { output: "11.1.0\n" },
    }).system;
    const raised = await createWindowsEnvironment(node("v24.1.0"), { nodeEngines: ">=26" }).probe("node");
    assert.equal(raised.readiness, "needsRepair");
    assert.match(raised.reason ?? "", /26/);
    assert.equal((await createWindowsEnvironment(node("v22.11.0"), { nodeEngines: ">=22.0.0" }).probe("node")).readiness, "ready");
  });

  it("accepts each tool's real version output", async () => {
    const { system } = fakeSystem({
      "git --version": { output: "git version 2.47.0.windows.1\n" },
      "pwsh --version": { output: "PowerShell 7.4.6\n" },
    });
    const environment = createWindowsEnvironment(system);
    assert.equal((await environment.probe("git")).readiness, "ready");
    assert.equal((await environment.probe("pwsh")).readiness, "ready");
  });

  it("accepts VS Code's multi-line version output and shows its first line", async () => {
    const { system, calls } = fakeSystem({ "code --version": { output: "1.105.1\r\n7d842fb85a0275a4a8e4d7e040d2625abbf7f084\r\nx64\r\n" } });
    assert.deepEqual(await createWindowsEnvironment(system).probe("vscode"), { readiness: "ready", version: "1.105.1" });
    assert.equal(calls[0]?.options.timeoutMs, 15_000);
  });

  it("accepts GitHub CLI's two-line version output and shows its first line", async () => {
    const { system } = fakeSystem({ "gh --version": { output: "gh version 2.106.1 (2026-11-20)\r\nhttps://github.com/cli/cli/releases/tag/v2.106.1\r\n" } });
    assert.deepEqual(await createWindowsEnvironment(system).probe("gh"), { readiness: "ready", version: "gh version 2.106.1 (2026-11-20)" });
  });

  it("does not check the GitHub sign-in: a student who is not signed in still has a ready GitHub CLI", async () => {
    const { system, calls } = fakeSystem({ "gh --version": { output: "gh version 2.106.1 (2026-11-20)\n" } });
    assert.equal((await createWindowsEnvironment(system).probe("gh")).readiness, "ready");
    assert.deepEqual(calls.map((call) => [call.command, ...call.args].join(" ")), ["gh --version"]);
  });

  it("needs repair when gh --version prints something other than a version", async () => {
    const { system } = fakeSystem({ "gh --version": { output: "error: 2.1\n" } });
    assert.equal((await createWindowsEnvironment(system).probe("gh")).readiness, "needsRepair");
  });

  it("needs repair when code --version prints something other than a version", async () => {
    const { system } = fakeSystem({ "code --version": { output: "Error: 1.2.3\nx64\n" } });
    assert.equal((await createWindowsEnvironment(system).probe("vscode")).readiness, "needsRepair");
  });
});

describe("Windows Environment Install", () => {
  it("installs Git, Node.js LTS, PowerShell 7, and GitHub CLI with silent winget", async () => {
    const { system, calls } = fakeSystem({ winget: { output: "Successfully installed\n" } });
    const environment = createWindowsEnvironment(system);
    for (const tool of ["git", "node", "pwsh", "gh"] as const) await environment.install(tool);
    assert.deepEqual(calls.map((call) => [call.command, ...call.args].join(" ")), [
      "winget install --id Git.Git -e --source winget --disable-interactivity -h --accept-package-agreements --accept-source-agreements",
      "winget install --id OpenJS.NodeJS.LTS -e --source winget --disable-interactivity -h --accept-package-agreements --accept-source-agreements",
      "winget install --id Microsoft.PowerShell -e --source winget --disable-interactivity -h --accept-package-agreements --accept-source-agreements",
      "winget install --id GitHub.cli -e --source winget --disable-interactivity -h --accept-package-agreements --accept-source-agreements",
    ]);
    assert.ok(calls.every((call) => call.options.timeoutMs === undefined), "installs never time out (ADR-0008)");
  });

  it("installs uv with the official install script", async () => {
    const { system, calls } = fakeSystem({ "powershell.exe": { output: "" } });
    await createWindowsEnvironment(system).install("uv");
    assert.deepEqual(calls.map((call) => [call.command, ...call.args]), [
      ["powershell.exe", "-ExecutionPolicy", "ByPass", "-c", "irm https://astral.sh/uv/install.ps1 | iex"],
    ]);
  });

  it("accepts winget exit codes 0, 3010, and already-installed, and rejects the rest", async () => {
    const accepted = [0, 3010, -1978335189, 2316632107];
    const rejected = [1, -1978335216, 2316632080];
    for (const exitCode of [...accepted, ...rejected]) {
      const { system } = fakeSystem({ winget: { exitCode, output: "winget output\n" } });
      const result = await createWindowsEnvironment(system).install("git");
      assert.equal(result.exitCode, exitCode);
      assert.equal(result.exitAccepted, accepted.includes(exitCode), String(exitCode));
      assert.equal(result.rebootRequired ?? false, exitCode === 3010, String(exitCode));
    }
  });

  it("reports a launch failure when winget cannot be found", async () => {
    const { system } = fakeSystem({});
    const result = await createWindowsEnvironment(system).install("pwsh");
    assert.equal(result.exitAccepted, false);
    assert.match(result.output, /無法啟動/);
  });

  it("reports installing while the installer runs and verifying once it exits", async () => {
    const reports: string[] = [];
    const { system } = fakeSystem({ winget: () => { reports.push("run"); return { output: "" }; } });
    await createWindowsEnvironment(system).install("git", undefined, (progress) => reports.push(progress.stage));
    assert.deepEqual(reports, ["installing", "run", "verifying"]);
  });

  it("does not report verifying after Abort Install", async () => {
    const reports: string[] = [];
    const { system } = fakeSystem({ winget: { aborted: true, exitCode: undefined } });
    await createWindowsEnvironment(system).install("git", new AbortController().signal, (progress) => reports.push(progress.stage));
    assert.deepEqual(reports, ["installing"]);
  });

  it("passes Abort Install through to the running installer", async () => {
    const controller = new AbortController();
    const { system, calls } = fakeSystem({ winget: { aborted: true, exitCode: undefined, output: "partial" } });
    const result = await createWindowsEnvironment(system).install("node", controller.signal);
    assert.equal(calls[0]?.options.signal, controller.signal);
    assert.equal(result.aborted, true);
    assert.equal(result.exitAccepted, false);
  });
});

describe("Windows Environment Install: VS Code", () => {
  it("downloads the User installer, checks Microsoft's signature, installs silently, and deletes it once VS Code is ready", async () => {
    const root = await weirdRoot();
    const { downloads, download } = fakeDownloads();
    const installer = path.join(root, "Downloads", "VSCodeUserSetup-x64.exe");
    let wingetAsked = false;
    const { system, calls } = fakeSystem(
      { [installer]: { exitCode: 0 }, "code --version": VSCODE_READY },
      { download, signature: async () => MICROSOFT, wingetAvailable: async () => { wingetAsked = true; return false; } },
    );
    const environment = createWindowsEnvironment(system, { managementDirectory: root, env: X64, retryDelayMs: 0 });
    const log = await environment.startLog();
    const reports: unknown[] = [];

    const result = await environment.install("vscode", undefined, (progress) => reports.push(progress));

    assert.deepEqual(downloads, [{ url: "https://update.code.visualstudio.com/latest/win32-x64-user/stable", destination: installer }]);
    const run = calls.find((call) => call.command === installer);
    assert.deepEqual(run?.args, [
      "/VERYSILENT",
      "/SUPPRESSMSGBOXES",
      "/NORESTART",
      "/MERGETASKS=desktopicon,addcontextmenufiles,addcontextmenufolders,addtopath,!runcode",
      `/LOG=${path.join(log.folder, "vscode-setup.log")}`,
    ]);
    assert.equal(run?.options.timeoutMs, undefined, "installs never time out (ADR-0008)");
    assert.deepEqual(reports, [
      { stage: "downloading", downloaded: 512, total: 1024 },
      { stage: "downloading", downloaded: 1024, total: 1024 },
      { stage: "installing" },
      { stage: "verifying" },
    ]);
    assert.equal(result.exitAccepted, true);
    assert.equal(result.exitCode, 0);
    assert.equal(await exists(installer), false);
    assert.equal(wingetAsked, false, "VS Code does not need winget");
    const text = await fs.readFile(path.join(log.folder, "install.log"), "utf8");
    assert.match(text, /win32-x64-user/);
    assert.match(text, /VSCodeUserSetup-x64\.exe/);
  });

  /** 一次 VS Code 安裝：回傳結果、下載紀錄與安裝檔路徑。 */
  async function installVsCode(setup: {
    env?: NodeJS.ProcessEnv;
    root?: string;
    downloads?: Parameters<typeof fakeDownloads>[0];
    signature?: EnvironmentSystem["signature"];
    installer?: Reply | ((call: Call) => Reply | Promise<Reply>);
    code?: Reply;
    signal?: AbortSignal;
  } = {}) {
    const root = setup.root ?? await weirdRoot();
    const fake = fakeDownloads(setup.downloads);
    const architecture = setup.env?.PROCESSOR_ARCHITECTURE === "ARM64" ? "arm64" : "x64";
    const installer = path.join(root, "Downloads", `VSCodeUserSetup-${architecture}.exe`);
    const signatures: string[] = [];
    const { system, calls } = fakeSystem(
      { [installer]: setup.installer ?? { exitCode: 0 }, "code --version": setup.code ?? VSCODE_READY },
      {
        download: fake.download,
        signature: async (file) => { signatures.push(file); return setup.signature ? setup.signature(file) : MICROSOFT; },
      },
    );
    const environment = createWindowsEnvironment(system, { managementDirectory: root, env: setup.env ?? X64, retryDelayMs: 0 });
    const result = await environment.install("vscode", setup.signal);
    const ran = calls.filter((call) => call.command === installer);
    return { root, result, downloads: fake.downloads, installer, ran, signatures, calls };
  }

  it("downloads the arm64 installer on ARM64 Windows", async () => {
    const { downloads } = await installVsCode({ env: { PROCESSOR_ARCHITECTURE: "ARM64" } });
    assert.equal(downloads[0]?.url, "https://update.code.visualstudio.com/latest/win32-arm64-user/stable");
  });

  it("downloads the x64 installer when a 32-bit VansPod runs on 64-bit Windows", async () => {
    const { downloads } = await installVsCode({ env: { PROCESSOR_ARCHITECTURE: "x86", PROCESSOR_ARCHITEW6432: "AMD64" } });
    assert.equal(downloads[0]?.url, "https://update.code.visualstudio.com/latest/win32-x64-user/stable");
  });

  it("fails without downloading on an architecture VS Code has no installer for", async () => {
    const { downloads, result } = await installVsCode({ env: { PROCESSOR_ARCHITECTURE: "x86" } });
    assert.equal(downloads.length, 0);
    assert.match(result.failure ?? "", /架構/);
  });

  it("does not run an installer whose signature is not valid, and deletes it", async () => {
    const { result, ran, installer } = await installVsCode({ signature: async () => ({ status: "HashMismatch", subject: MICROSOFT.subject }) });
    assert.equal(ran.length, 0);
    assert.equal(result.exitAccepted, false);
    assert.match(result.failure ?? "", /簽章/);
    assert.equal(await exists(installer), false);
  });

  it("does not run a validly signed installer from a publisher other than Microsoft", async () => {
    const { result, ran } = await installVsCode({ signature: async () => ({ status: "Valid", subject: "CN=Microsoft Corporation Fake, O=Contoso, C=US" }) });
    assert.equal(ran.length, 0);
    assert.match(result.failure ?? "", /簽章/);
  });

  it("retries a temporary download failure until it succeeds", async () => {
    const { downloads, ran, result } = await installVsCode({ downloads: [new Error("ECONNRESET"), new Error("ECONNRESET"), "ok"] });
    assert.equal(downloads.length, 3);
    assert.equal(ran.length, 1);
    assert.equal(result.exitAccepted, true);
  });

  it("gives up after 3 failed downloads and reports why", async () => {
    const { downloads, ran, result } = await installVsCode({ downloads: [new DownloadHttpError(503)] });
    assert.equal(downloads.length, 3);
    assert.equal(ran.length, 0);
    assert.equal(result.exitAccepted, false);
    assert.match(result.failure ?? "", /下載失敗.*HTTP 503/);
  });

  it("retries only temporary download failures: network errors, 5xx, 408, 429, and incomplete downloads", async () => {
    const temporary = [new Error("ECONNRESET"), new Error("下載未完成"), new DownloadHttpError(500), new DownloadHttpError(408), new DownloadHttpError(429)];
    for (const failure of temporary) {
      const { downloads } = await installVsCode({ downloads: [failure, "ok"] });
      assert.equal(downloads.length, 2, failure.message);
    }
    for (const status of [400, 403, 404, 410]) {
      const { downloads, ran, result } = await installVsCode({ downloads: [new DownloadHttpError(status), "ok"] });
      assert.equal(downloads.length, 1, String(status));
      assert.equal(ran.length, 0);
      assert.match(result.failure ?? "", new RegExp(`HTTP ${status}`));
    }
  });

  it("cancels a download on Abort Install without retrying and leaves no partial file", async () => {
    const controller = new AbortController();
    const { downloads, ran, result, installer } = await installVsCode({
      signal: controller.signal,
      downloads: [async (destination) => {
        await fs.writeFile(destination, "MZ half");
        controller.abort();
        throw new DOMException("aborted", "AbortError");
      }],
    });
    assert.equal(downloads.length, 1);
    assert.equal(ran.length, 0);
    assert.equal(result.aborted, true);
    assert.equal(await exists(installer), false);
  });

  it("deletes the installer right away when Abort Install stops it after launch", async () => {
    const { result, installer, ran } = await installVsCode({ installer: { aborted: true, exitCode: undefined, output: "partial" } });
    assert.equal(ran.length, 1);
    assert.equal(result.aborted, true);
    assert.equal(result.exitAccepted, false);
    assert.equal(await exists(installer), false);
  });

  it("passes Abort Install through to the running installer", async () => {
    const controller = new AbortController();
    const { ran } = await installVsCode({ signal: controller.signal });
    assert.equal(ran[0]?.options.signal, controller.signal);
  });

  it("fails when the installer exits non-zero and VS Code still does not verify, keeping the installer for a retry", async () => {
    const { result, installer } = await installVsCode({ installer: { exitCode: 1, output: "Setup failed" }, code: { exitCode: 1, output: "1.90.0\n" } });
    assert.equal(result.exitCode, 1);
    assert.equal(result.exitAccepted, false);
    assert.equal(await exists(installer), true);
  });

  it("reuses a kept installer on retry after checking its signature again", async () => {
    const first = await installVsCode({ code: { notFound: true } });
    assert.equal(await exists(first.installer), true);
    const retry = await installVsCode({ root: first.root });
    assert.equal(retry.downloads.length, 0);
    assert.deepEqual(retry.signatures, [first.installer]);
    assert.equal(retry.ran.length, 1);
    assert.equal(await exists(first.installer), false);
  });

  it("downloads again when the kept installer's signature no longer checks out", async () => {
    const first = await installVsCode({ code: { notFound: true } });
    let checks = 0;
    const retry = await installVsCode({
      root: first.root,
      signature: async () => (checks++ === 0 ? { status: "HashMismatch", subject: MICROSOFT.subject } : MICROSOFT),
    });
    assert.equal(retry.downloads.length, 1);
    assert.equal(retry.ran.length, 1);
  });

  it("verifies VS Code exactly once after installing and returns that verdict", async () => {
    const ready = await installVsCode();
    assert.equal(ready.calls.filter((call) => call.command === "code").length, 1);
    assert.deepEqual(ready.result.verified, { readiness: "ready", version: "1.105.1" });
    const broken = await installVsCode({ code: { notFound: true } });
    assert.equal(broken.calls.filter((call) => call.command === "code").length, 1);
    assert.equal(broken.result.verified?.readiness, "missing");
  });

  it("asks for a reboot when the installer exits 3010", async () => {
    const { result } = await installVsCode({ installer: { exitCode: 3010 } });
    assert.equal(result.exitAccepted, true);
    assert.equal(result.rebootRequired, true);
  });
});

describe("Environment Install logs", () => {
  async function tempRoot(): Promise<string> {
    return fs.mkdtemp(path.join(os.tmpdir(), "vanspod 安裝紀錄 "));
  }

  async function readLog(folder: string): Promise<string> {
    return fs.readFile(path.join(folder, "install.log"), "utf8");
  }

  it("writes each tool's command, output, exit code, and verification into InstallLogs\\<time>", async () => {
    const root = await tempRoot();
    const { system } = fakeSystem({
      winget: { exitCode: 3010, output: "Successfully installed Git\n" },
      "git --version": { output: "git version 2.47.0.windows.1\n" },
    });
    const environment = createWindowsEnvironment(system, {
      managementDirectory: root,
      now: () => new Date(2026, 9, 20, 23, 5, 9),
    });

    const log = await environment.startLog();
    await environment.install("git");
    await log.verified("git", await environment.probe("git"));
    await log.finish("完成");

    assert.equal(log.folder, path.join(root, "InstallLogs", "2026-10-20_230509"));
    const text = await readLog(log.folder);
    assert.match(text, /winget install --id Git\.Git -e/);
    assert.match(text, /Successfully installed Git/);
    assert.match(text, /結束碼：3010/);
    assert.match(text, /已就緒.*git version 2\.47\.0/);
    assert.match(text, /完成/);
  });

  it("keeps only the 10 most recent install logs", async () => {
    const root = await tempRoot();
    const { system } = fakeSystem({});
    let minute = 0;
    const environment = createWindowsEnvironment(system, {
      managementDirectory: root,
      now: () => new Date(2026, 9, 20, 10, minute++, 0),
    });
    const folders: string[] = [];
    for (let run = 0; run < 12; run += 1) folders.push((await environment.startLog()).folder);

    const kept = (await fs.readdir(path.join(root, "InstallLogs"))).sort();
    assert.deepEqual(kept, folders.slice(2).map((folder) => path.basename(folder)));
  });

  it("gives two installs started in the same second separate folders", async () => {
    const root = await tempRoot();
    const { system } = fakeSystem({});
    const environment = createWindowsEnvironment(system, { managementDirectory: root, now: () => new Date(2026, 9, 20, 10, 0, 0) });
    const first = await environment.startLog();
    const second = await environment.startLog();
    assert.notEqual(first.folder, second.folder);
  });

  it("records an aborted install", async () => {
    const root = await tempRoot();
    const { system } = fakeSystem({ winget: { aborted: true, exitCode: undefined, output: "Downloading 40%" } });
    const environment = createWindowsEnvironment(system, { managementDirectory: root });
    const log = await environment.startLog();
    await environment.install("node", new AbortController().signal);
    await log.finish("已中止");

    const text = await readLog(log.folder);
    assert.match(text, /OpenJS\.NodeJS\.LTS/);
    assert.match(text, /Downloading 40%/);
    assert.match(text, /結束碼：已中止/);
    assert.match(text, /結果：已中止/);
  });

  it("records a failed install with its exit code and failed verification", async () => {
    const root = await tempRoot();
    const { system } = fakeSystem({ winget: { exitCode: 1, output: "Installer failed\n" } });
    const environment = createWindowsEnvironment(system, { managementDirectory: root });
    const log = await environment.startLog();
    await environment.install("pwsh");
    await log.verified("pwsh", await environment.probe("pwsh"));

    const text = await readLog(log.folder);
    assert.match(text, /結束碼：1/);
    assert.match(text, /Installer failed/);
    assert.match(text, /驗證 PowerShell 7：未安裝：找不到 pwsh/);
  });

  it("opens an install log folder in File Explorer", async () => {
    const { system, opened } = fakeSystem({});
    await createWindowsEnvironment(system).openLogFolder("C:\\Users\\學生 A\\VansPod\\InstallLogs\\2026-10-20_100000");
    assert.deepEqual(opened, ["C:\\Users\\學生 A\\VansPod\\InstallLogs\\2026-10-20_100000"]);
  });
});

describe("Windows Environment Install without winget", () => {
  const GIT_SIGNER = { status: "Valid", subject: "CN=Johannes Schindelin, O=Johannes Schindelin, L=Bruehl, C=DE" };
  const OPENJS = { status: "Valid", subject: "CN=OpenJS Foundation, O=OpenJS Foundation, L=San Francisco, S=California, C=US" };
  const GIT_RELEASE = {
    tag_name: "v2.51.0.windows.1",
    assets: [
      { name: "Git-2.51.0-64-bit.tar.bz2", browser_download_url: "https://github.com/git-for-windows/git/releases/download/v2.51.0.windows.1/Git-2.51.0-64-bit.tar.bz2" },
      { name: "Git-2.51.0-64-bit.exe", browser_download_url: "https://github.com/git-for-windows/git/releases/download/v2.51.0.windows.1/Git-2.51.0-64-bit.exe" },
      { name: "Git-2.51.0-arm64.exe", browser_download_url: "https://github.com/git-for-windows/git/releases/download/v2.51.0.windows.1/Git-2.51.0-arm64.exe" },
      { name: "PortableGit-2.51.0-64-bit.7z.exe", browser_download_url: "https://github.com/git-for-windows/git/releases/download/v2.51.0.windows.1/PortableGit-2.51.0-64-bit.7z.exe" },
    ],
  };
  const PWSH_RELEASE = {
    tag_name: "v7.5.3",
    assets: [
      { name: "PowerShell-7.5.3-win-x64.zip", browser_download_url: "https://github.com/PowerShell/PowerShell/releases/download/v7.5.3/PowerShell-7.5.3-win-x64.zip" },
      { name: "PowerShell-7.5.3-win-x64.msi", browser_download_url: "https://github.com/PowerShell/PowerShell/releases/download/v7.5.3/PowerShell-7.5.3-win-x64.msi" },
      { name: "PowerShell-7.5.3-win-arm64.msi", browser_download_url: "https://github.com/PowerShell/PowerShell/releases/download/v7.5.3/PowerShell-7.5.3-win-arm64.msi" },
    ],
  };
  // 簽署者名稱含逗號時，憑證主體會把它加上引號。
  const GITHUB = { status: "Valid", subject: 'CN="GitHub, Inc.", O="GitHub, Inc.", L=San Francisco, S=California, C=US' };
  const GH_RELEASE = {
    tag_name: "v2.106.1",
    assets: [
      { name: "gh_2.106.1_windows_386.msi", browser_download_url: "https://github.com/cli/cli/releases/download/v2.106.1/gh_2.106.1_windows_386.msi" },
      { name: "gh_2.106.1_windows_amd64.zip", browser_download_url: "https://github.com/cli/cli/releases/download/v2.106.1/gh_2.106.1_windows_amd64.zip" },
      { name: "gh_2.106.1_windows_amd64.msi", browser_download_url: "https://github.com/cli/cli/releases/download/v2.106.1/gh_2.106.1_windows_amd64.msi" },
      { name: "gh_2.106.1_windows_arm64.msi", browser_download_url: "https://github.com/cli/cli/releases/download/v2.106.1/gh_2.106.1_windows_arm64.msi" },
    ],
  };
  const NODE_INDEX = [
    { version: "v25.1.0", lts: false },
    { version: "v24.11.0", lts: "Krypton" },
    { version: "v22.21.1", lts: "Jod" },
  ];
  const LOOKUPS: Record<string, unknown> = {
    "https://api.github.com/repos/git-for-windows/git/releases/latest": GIT_RELEASE,
    "https://api.github.com/repos/PowerShell/PowerShell/releases/latest": PWSH_RELEASE,
    "https://nodejs.org/dist/index.json": NODE_INDEX,
    "https://api.github.com/repos/cli/cli/releases/latest": GH_RELEASE,
  };
  const READY: Record<string, Reply> = {
    "git --version": { output: "git version 2.51.0.windows.1\n" },
    "pwsh --version": { output: "PowerShell 7.5.3\n" },
    "node --version": { output: "v24.11.0\n" },
    "node -p Boolean(process.release.lts)": { output: "true\n" },
    "npm --version": { output: "11.6.1\n" },
    "code --version": VSCODE_READY,
    "gh --version": { output: "gh version 2.106.1 (2026-11-20)\n" },
  };

  /** 沒有 winget 的電腦（winget: true 時有）：fetchJson 依網址回覆最新版本資訊。 */
  async function noWinget(setup: {
    env?: NodeJS.ProcessEnv;
    replies?: Record<string, Reply>;
    signature?: EnvironmentSystem["signature"];
    fetchJson?: EnvironmentSystem["fetchJson"];
    winget?: boolean;
  } = {}) {
    const root = await weirdRoot();
    const fake = fakeDownloads();
    const lookups: string[] = [];
    const cache = path.join(root, "Downloads");
    const { system, calls } = fakeSystem(
      {
        winget: { output: "Successfully installed\n" },
        msiexec: { exitCode: 0 },
        "powershell.exe": { output: "" },
        [path.join(cache, "Git-2.51.0-64-bit.exe")]: { exitCode: 0 },
        [path.join(cache, "Git-2.51.0-arm64.exe")]: { exitCode: 0 },
        [path.join(cache, "VSCodeUserSetup-x64.exe")]: { exitCode: 0 },
        ...READY,
        ...setup.replies,
      },
      {
        download: fake.download,
        signature: setup.signature ?? (async (file) => (/node-/.test(file) ? OPENJS : /Git-/.test(file) ? GIT_SIGNER : /gh_/.test(file) ? GITHUB : MICROSOFT)),
        wingetAvailable: async () => setup.winget ?? false,
        // 這組測試看的是官方下載備援；Windows 太舊時不準備 winget，直接走備援。
        windowsBuild: async () => 17134,
        fetchJson: async (url, options) => {
          lookups.push(url);
          if (setup.fetchJson) return setup.fetchJson(url, options);
          return { status: 200, body: LOOKUPS[url] };
        },
      },
    );
    const environment = createWindowsEnvironment(system, { managementDirectory: root, env: setup.env ?? X64, retryDelayMs: 0 });
    const log = await environment.startLog();
    return { root, environment, log, calls, downloads: fake.downloads, lookups, cache };
  }

  it("downloads Git for Windows from its latest GitHub release and installs it silently", async () => {
    const { environment, calls, downloads, cache, log } = await noWinget();
    const result = await environment.install("git");
    const installer = path.join(cache, "Git-2.51.0-64-bit.exe");
    assert.deepEqual(downloads, [{ url: GIT_RELEASE.assets[1]!.browser_download_url, destination: installer }]);
    assert.ok(!calls.some((call) => call.command === "winget"));
    const run = calls.find((call) => call.command === installer);
    assert.deepEqual(run?.args, ["/VERYSILENT", "/NORESTART", "/NOCANCEL", "/SP-", "/SUPPRESSMSGBOXES", `/LOG=${path.join(log.folder, "git-setup.log")}`]);
    assert.equal(result.exitAccepted, true);
    assert.equal(await exists(installer), false);
  });

  it("downloads the latest Node.js LTS MSI from nodejs.org and installs it with msiexec", async () => {
    const { environment, calls, downloads, cache, log, lookups } = await noWinget();
    const result = await environment.install("node");
    const installer = path.join(cache, "node-v24.11.0-x64.msi");
    assert.deepEqual(lookups, ["https://nodejs.org/dist/index.json"]);
    assert.deepEqual(downloads, [{ url: "https://nodejs.org/dist/v24.11.0/node-v24.11.0-x64.msi", destination: installer }]);
    const run = calls.find((call) => call.command === "msiexec");
    assert.deepEqual(run?.args, ["/i", installer, "/qn", "/norestart", "/L*v", path.join(log.folder, "node-setup.log")]);
    assert.equal(result.exitAccepted, true);
  });

  it("downloads the latest PowerShell 7 MSI from its GitHub release and installs it with msiexec", async () => {
    const { environment, calls, downloads, cache, log } = await noWinget();
    const result = await environment.install("pwsh");
    const installer = path.join(cache, "PowerShell-7.5.3-win-x64.msi");
    assert.deepEqual(downloads, [{ url: PWSH_RELEASE.assets[1]!.browser_download_url, destination: installer }]);
    const run = calls.find((call) => call.command === "msiexec");
    assert.deepEqual(run?.args, ["/i", installer, "/qn", "/norestart", "ADD_PATH=1", "/L*v", path.join(log.folder, "pwsh-setup.log")]);
    assert.equal(result.exitAccepted, true);
  });

  it("downloads the latest GitHub CLI MSI from its GitHub release and installs it with msiexec", async () => {
    const { environment, calls, downloads, cache, log, lookups } = await noWinget();
    const result = await environment.install("gh");
    const installer = path.join(cache, "gh_2.106.1_windows_amd64.msi");
    assert.deepEqual(lookups, ["https://api.github.com/repos/cli/cli/releases/latest"]);
    assert.deepEqual(downloads, [{ url: GH_RELEASE.assets[2]!.browser_download_url, destination: installer }]);
    const run = calls.find((call) => call.command === "msiexec");
    assert.deepEqual(run?.args, ["/i", installer, "/qn", "/norestart", "/L*v", path.join(log.folder, "gh-setup.log")]);
    assert.equal(result.exitAccepted, true);
    assert.equal(await exists(installer), false);
  });

  it("picks each tool's arm64 installer on ARM64 Windows", async () => {
    const { environment, downloads } = await noWinget({ env: { PROCESSOR_ARCHITECTURE: "ARM64" } });
    for (const tool of ["git", "node", "pwsh", "gh"] as const) await environment.install(tool);
    assert.deepEqual(downloads.map((download) => download.url), [
      GIT_RELEASE.assets[2]!.browser_download_url,
      "https://nodejs.org/dist/v24.11.0/node-v24.11.0-arm64.msi",
      PWSH_RELEASE.assets[2]!.browser_download_url,
      GH_RELEASE.assets[3]!.browser_download_url,
    ]);
  });

  it("keeps using winget, without looking up versions, when winget is available", async () => {
    const { environment, calls, downloads, lookups } = await noWinget({ winget: true });
    for (const tool of ["git", "node", "pwsh", "gh"] as const) await environment.install(tool);
    assert.equal(calls.filter((call) => call.command === "winget").length, 4);
    assert.deepEqual(lookups, []);
    assert.deepEqual(downloads, []);
  });

  it("installs uv with its install script whether or not winget is available", async () => {
    const { environment, calls, lookups } = await noWinget();
    await environment.install("uv");
    assert.deepEqual(calls.map((call) => call.command), ["powershell.exe"]);
    assert.deepEqual(lookups, []);
  });

  it("still installs VS Code when Git cannot be installed without winget", async () => {
    const { environment, calls, cache } = await noWinget({ fetchJson: async (url) => ({ status: url.includes("api.github.com") ? 503 : 200, body: undefined }) });
    const git = await environment.install("git");
    const vscode = await environment.install("vscode");
    assert.equal(git.exitAccepted, false);
    assert.match(git.failure ?? "", /git.*HTTP 503.*重試/);
    assert.equal(vscode.exitAccepted, true);
    assert.ok(calls.some((call) => call.command === path.join(cache, "VSCodeUserSetup-x64.exe")));
  });

  it("does not run an installer signed by someone other than the tool's publisher", async () => {
    const wrong = { status: "Valid", subject: "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US" };
    for (const tool of ["git", "node"] as const) {
      const { environment, calls } = await noWinget({ signature: async () => wrong });
      const result = await environment.install(tool);
      assert.ok(!calls.some((call) => call.command === "msiexec" || /Git-/.test(call.command)), tool);
      assert.match(result.failure ?? "", /簽章/, tool);
    }
    const { environment, calls } = await noWinget({ signature: async () => ({ status: "Valid", subject: "CN=OpenJS Foundation, O=OpenJS Foundation" }) });
    const result = await environment.install("pwsh");
    assert.ok(!calls.some((call) => call.command === "msiexec"));
    assert.match(result.failure ?? "", /簽章/);
  });

  it("runs the GitHub CLI installer only when GitHub, Inc. signed it", async () => {
    const others = [
      MICROSOFT,
      { status: "Valid", subject: "CN=GitHub, O=GitHub, C=US" },
      { status: "Valid", subject: 'CN="GitHub, Inc. Mirror", O="GitHub, Inc. Mirror", C=US' },
    ];
    for (const signer of others) {
      const { environment, calls } = await noWinget({ signature: async () => signer });
      const result = await environment.install("gh");
      assert.ok(!calls.some((call) => call.command === "msiexec"), signer.subject);
      assert.match(result.failure ?? "", /簽章/, signer.subject);
    }
  });

  it("shows a GitHub rate limit as a failure the student can retry", async () => {
    for (const status of [403, 429]) {
      const { environment, downloads, log } = await noWinget({ fetchJson: async () => ({ status, body: { message: "API rate limit exceeded" } }) });
      const result = await environment.install("pwsh");
      assert.deepEqual(downloads, []);
      assert.equal(result.exitAccepted, false);
      assert.match(result.failure ?? "", /GitHub 查詢次數已達上限.*重試/);
      assert.match(await fs.readFile(path.join(log.folder, "install.log"), "utf8"), /GitHub 查詢次數已達上限/);
    }
  });

  it("shows a failed or unusable version lookup as a failure the student can retry", async () => {
    const cases: Array<EnvironmentSystem["fetchJson"]> = [
      async () => { throw new Error("getaddrinfo ENOTFOUND nodejs.org"); },
      async () => ({ status: 500, body: undefined }),
      async () => ({ status: 200, body: [{ version: "v25.1.0", lts: false }] }),
    ];
    for (const fetchJson of cases) {
      const { environment, downloads } = await noWinget({ fetchJson });
      const result = await environment.install("node");
      assert.deepEqual(downloads, []);
      assert.match(result.failure ?? "", /Node\.js.*重試/);
    }
  });

  it("stops at the version lookup on Abort Install", async () => {
    const controller = new AbortController();
    const { environment, downloads } = await noWinget({
      fetchJson: async () => { controller.abort(); throw new DOMException("aborted", "AbortError"); },
    });
    const result = await environment.install("git", controller.signal);
    assert.equal(result.aborted, true);
    assert.deepEqual(downloads, []);
  });
});

describe("Open VS Code", () => {
  it("starts VS Code on a folder whose path has Chinese, spaces, and punctuation, without waiting for it", async () => {
    const started: Array<{ command: string; args: string[] }> = [];
    const { system, calls } = fakeSystem({}, { async start(command, args) { started.push({ command, args }); } });
    const environment = createWindowsEnvironment(system);

    await environment.openVsCode("D:\\課程 O'Neil!\\lesson 1");
    await environment.openVsCode();

    assert.deepEqual(started, [
      { command: "code", args: ["D:\\課程 O'Neil!\\lesson 1"] },
      { command: "code", args: [] },
    ]);
    assert.deepEqual(calls, [], "opening VS Code does not run and wait on a process");
  });
});

/** 共用就緒測試案例：Host Setup 的引擎測試讀同一份檔（ADR-0018）。 */
describe("Shared Environment Tool Readiness cases", () => {
  const cases = loadReadinessCases();

  it("cover all seven tools of Environment Install and Host Setup", () => {
    assert.deepEqual([...new Set(cases.map((item) => item.tool))].sort(), ["gh", "git", "node", "pwsh", "uv", "vanspod", "vscode"]);
  });

  // VansPod（npm）只在 Host Setup 判定；Environment Install 沒有這個工具。
  for (const item of cases.filter((entry) => entry.tool !== "vanspod")) {
    it(`${item.tool}: ${item.name}`, async () => {
      const replies: Record<string, Reply> = {};
      for (const check of item.checks) {
        replies[[check.command, ...(check.args ?? [])].join(" ")] = {
          output: check.stdout ?? "",
          exitCode: check.exitCode === null ? undefined : (check.exitCode ?? 0),
          notFound: check.notFound ?? false,
          timedOut: check.timedOut ?? false,
        };
      }
      const { system } = fakeSystem(replies);
      const result = await createWindowsEnvironment(system).probe(item.tool as Exclude<Tool, "vanspod">);
      assert.equal(result.readiness, item.expected.state);
      if (item.expected.version !== undefined) assert.equal(result.version, item.expected.version);
      if (item.expected.reasonKeyword !== undefined) {
        assert.ok((result.reason ?? "").includes(item.expected.reasonKeyword), `reason「${result.reason}」應包含「${item.expected.reasonKeyword}」`);
      }
    });
  }
});

/** 沒有 winget 的電腦：第一次偵測沒有，Add-AppxPackage 成功之後才有。 */
function wingetBootstrap(options: { build?: number | undefined; download?: Array<"ok" | Error>; signature?: (file: string) => { status: string; subject: string }; install?: { ok: boolean; error?: string; aborted?: boolean }; availableAfter?: boolean } = {}) {
  const fakes = fakeDownloads(options.download ?? ["ok", "ok"]);
  const installs: Array<{ bundle: string; dependencies: string[] }> = [];
  const signed: string[] = [];
  const events: string[] = [];
  let installed = false;
  const overrides: Partial<EnvironmentSystem> = {
    async wingetAvailable() { events.push("detect"); return installed; },
    async windowsBuild() { events.push("build"); return "build" in options ? options.build : 19045; },
    download: async (url, destination, downloadOptions) => { events.push(`download ${path.basename(url)}`); return fakes.download(url, destination, downloadOptions); },
    async signature(file) { signed.push(path.basename(file)); return options.signature?.(file) ?? MICROSOFT; },
    async installWingetPackage(bundle, dependencies) {
      events.push("add-appx");
      installs.push({ bundle, dependencies });
      const result = options.install ?? { ok: true };
      installed = result.ok && (options.availableAfter ?? true);
      return result;
    },
  };
  // Expand-Archive 的假動作：在目標資料夾放四個架構的相依套件。
  const expand = async (call: Call): Promise<Reply> => {
    events.push("expand");
    const destination = /-DestinationPath '((?:[^']|'')*)'/.exec(call.args.join(" "))![1].replace(/''/g, "'");
    for (const architecture of ["x64", "x86", "arm64"]) {
      await fs.mkdir(path.join(destination, architecture), { recursive: true });
      for (const name of ["VCLibs", "VCLibs.UWPDesktop", "UI.Xaml"]) await fs.writeFile(path.join(destination, architecture, `${name}.${architecture}.appx`), "appx");
    }
    return {};
  };
  return { ...fakes, installs, signed, events, overrides, expand };
}

const WINGET_RELEASE = "https://github.com/microsoft/winget-cli/releases/latest/download/";
const WINGET_INSTALL = "winget install --id Git.Git -e --source winget --disable-interactivity -h --accept-package-agreements --accept-source-agreements";

describe("Windows Environment Install prepares winget (ADR-0018)", () => {
  async function prepared(options: Parameters<typeof wingetBootstrap>[0] = {}, replies: Record<string, Reply | ((call: Call) => Reply | Promise<Reply>)> = {}) {
    const root = await weirdRoot();
    const boot = wingetBootstrap(options);
    const { system, calls } = fakeSystem({ winget: { output: "ok" }, "powershell.exe": boot.expand, ...replies }, boot.overrides);
    const environment = createWindowsEnvironment(system, { managementDirectory: root, env: X64, retryDelayMs: 0 });
    const log = await environment.startLog();
    return { ...boot, calls, environment, root, log };
  }
  const logText = async (log: { folder: string }) => (await fs.readdir(log.folder)).length > 0
    ? (await Promise.all((await fs.readdir(log.folder)).map((name) => fs.readFile(path.join(log.folder, name), "utf8")))).join("\n") : "";

  it("downloads and verifies the App Installer for the signed-in user, then installs the tool with winget", async () => {
    const run = await prepared();
    const result = await run.environment.install("git");
    assert.deepEqual(run.downloads.map((download) => download.url), [WINGET_RELEASE + "DesktopAppInstaller_Dependencies.zip", WINGET_RELEASE + "Microsoft.DesktopAppInstaller_8wekyb3d8bbwe.msixbundle"]);
    assert.equal(run.installs.length, 1);
    assert.equal(path.basename(run.installs[0].bundle), "Microsoft.DesktopAppInstaller_8wekyb3d8bbwe.msixbundle");
    assert.deepEqual(run.installs[0].dependencies.map((file) => path.basename(file)).sort(), ["UI.Xaml.x64.appx", "VCLibs.UWPDesktop.x64.appx", "VCLibs.x64.appx"]);
    assert.deepEqual(run.signed.sort(), ["Microsoft.DesktopAppInstaller_8wekyb3d8bbwe.msixbundle", "UI.Xaml.x64.appx", "VCLibs.UWPDesktop.x64.appx", "VCLibs.x64.appx"]);
    assert.equal(run.calls.filter((call) => call.command === "winget").map((call) => [call.command, ...call.args].join(" "))[0], WINGET_INSTALL);
    assert.equal(result.exitAccepted, true);
    assert.equal(result.failure, undefined);
  });

  it("prepares winget only once for two winget tools", async () => {
    const run = await prepared();
    await run.environment.install("git");
    await run.environment.install("gh");
    assert.equal(run.installs.length, 1);
    assert.equal(run.downloads.length, 2);
    assert.equal(run.calls.filter((call) => call.command === "winget").length, 2);
  });

  it("does not prepare winget for VS Code or uv", async () => {
    const run = await prepared({}, { "powershell.exe": { output: "" }, "code": { output: "1.105.1\nabc\nx64\n" } });
    await run.environment.install("uv");
    assert.deepEqual(run.events, []);
    assert.equal(run.downloads.length, 0);
  });

  it("does not prepare winget when it is already available", async () => {
    const { system } = fakeSystem({ winget: { output: "ok" } }, { windowsBuild: async () => { throw new Error("must not ask"); } });
    await createWindowsEnvironment(system).install("git");
  });

  it("uses the official download without any winget download on Windows before build 17763", async () => {
    const run = await prepared({ build: 17134 });
    const result = await run.environment.install("git");
    assert.equal(run.downloads.length, 0);
    assert.equal(run.installs.length, 0);
    assert.equal(run.calls.filter((call) => call.command === "winget").length, 0, "falls back to the official download");
    assert.ok(result.failure, "the fake system has no official version info, so the fallback itself fails");
    assert.match(await logText(run.log), /Windows 版本太舊（build 17134）/);
  });

  for (const scenario of [
    { name: "the download fails", options: { download: [new Error("連線中斷")] }, reason: /下載失敗：連線中斷/ },
    { name: "the signature is not valid", options: { signature: () => ({ status: "HashMismatch", subject: MICROSOFT.subject }) }, reason: /簽章驗證失敗（HashMismatch/ },
    { name: "the signer is not Microsoft", options: { signature: () => ({ status: "Valid", subject: "CN=Evil, O=Microsoft Corporation Evil, C=US" }) }, reason: /簽章驗證失敗/ },
    { name: "Add-AppxPackage fails", options: { install: { ok: false, error: "0x80073CF3" } }, reason: /Add-AppxPackage 失敗：0x80073CF3/ },
    { name: "winget is still missing after the install", options: { availableAfter: false }, reason: /安裝後仍找不到 winget/ },
  ] as const) {
    it(`records no winget when ${scenario.name}, keeps the files, never retries, and does not fail the tool`, async () => {
      const run = await prepared(scenario.options as Parameters<typeof wingetBootstrap>[0]);
      const first = await run.environment.install("git");
      const second = await run.environment.install("gh");
      // 後面的工具走官方下載備援（假系統沒有版本資訊，所以停在查詢）；不是 winget 準備的失敗。
      for (const result of [first, second]) assert.doesNotMatch(result.failure ?? "", /winget 安裝失敗/);
      assert.equal(run.calls.filter((call) => call.command === "winget").length, 0, "no winget install command");
      assert.equal(run.installs.length <= 1, true, "no retry");
      assert.equal(run.events.filter((event) => event === "build").length, 1, "prepared once");
      const text = await logText(run.log);
      assert.match(text, scenario.reason);
      assert.match(text, /不重試/);
      if (scenario.name.startsWith("the signature") || scenario.name.startsWith("the signer")) assert.equal(run.installs.length, 0, "the package never runs");
    });
  }

  it("deletes the downloaded winget files once winget is available", async () => {
    const run = await prepared();
    await run.environment.install("git");
    assert.equal(await exists(path.join(run.root, "Downloads", "winget")), false);
  });

  it("keeps the downloaded winget files after a failure", async () => {
    const run = await prepared({ install: { ok: false, error: "x" } });
    await run.environment.install("git");
    assert.equal(await exists(path.join(run.root, "Downloads", "winget", "Microsoft.DesktopAppInstaller_8wekyb3d8bbwe.msixbundle")), true);
  });

  it("reports the preparation as downloading with a percentage, then installing, then done, apart from the tool", async () => {
    const run = await prepared();
    const preparation: unknown[] = [];
    const tool: string[] = [];
    await run.environment.install("git", undefined, (progress) => tool.push(progress.stage), (progress) => preparation.push(progress));
    assert.deepEqual(preparation.filter((report) => (report as { stage: string }).stage !== "downloading" || (report as { downloaded: number }).downloaded > 0), [
      { stage: "downloading", downloaded: 512, total: 1024, partIndex: 1, partCount: 2 },
      { stage: "downloading", downloaded: 1024, total: 1024, partIndex: 1, partCount: 2 },
      { stage: "downloading", downloaded: 512, total: 1024, partIndex: 2, partCount: 2 },
      { stage: "downloading", downloaded: 1024, total: 1024, partIndex: 2, partCount: 2 },
      { stage: "installing" },
      { stage: "done" },
    ]);
    assert.deepEqual(tool, ["installing", "verifying"], "a winget tool shows only installing");
  });

  it("reports a failed preparation with its reason, apart from the tool", async () => {
    const { system } = fakeSystem({ winget: { output: "ok" } });
    const preparation: unknown[] = [];
    const environment = createWindowsEnvironment({ ...system, wingetAvailable: async () => false, windowsBuild: async () => 17000 });
    await environment.install("git", undefined, undefined, (progress) => preparation.push(progress));
    assert.equal(preparation.length, 1);
    assert.equal((preparation[0] as { stage: string }).stage, "failed");
    assert.match((preparation[0] as { reason: string }).reason, /Windows 版本太舊/);
  });

  describe("Abort Install while preparing winget", () => {
    const winget = (run: { root: string }) => path.join(run.root, "Downloads", "winget");
    async function abortedAt(point: "zip" | "bundle" | "expand" | "install" | "installed") {
      const controller = new AbortController();
      const abortDownload = async (destination: string) => { await fs.writeFile(destination, "partial"); controller.abort(); throw new DOMException("aborted", "AbortError"); };
      const root = await weirdRoot();
      const boot = wingetBootstrap({ install: point === "installed" ? { ok: true } : point === "install" ? { ok: false, aborted: true } : undefined });
      const fakes = fakeDownloads(point === "zip" ? [abortDownload] : point === "bundle" ? ["ok", abortDownload] : ["ok", "ok"]);
      const overrides: Partial<EnvironmentSystem> = {
        ...boot.overrides,
        download: async (url, destination, options) => { boot.events.push(`download ${path.basename(url)}`); return fakes.download(url, destination, options); },
        fetchJson: async () => { throw new Error("no official download after abort"); },
      };
      if (point === "installed") {
        const install = overrides.installWingetPackage!;
        overrides.installWingetPackage = async (...args) => { const result = await install(...args); controller.abort(); return result; };
      }
      const expand = point === "expand"
        ? async (call: Call): Promise<Reply> => { await boot.expand(call); controller.abort(); return { aborted: true, exitCode: undefined }; }
        : boot.expand;
      const { system, calls } = fakeSystem({ winget: { output: "ok" }, "powershell.exe": expand }, overrides);
      const environment = createWindowsEnvironment(system, { managementDirectory: root, env: X64, retryDelayMs: 0 });
      await environment.startLog();
      const result = await environment.install("git", controller.signal);
      return { result, root, calls, events: boot.events, environment, controller, installs: boot.installs };
    }

    for (const point of ["zip", "bundle", "expand", "install", "installed"] as const) {
      it(`deletes the whole winget download folder at once when aborted at ${point}, without the official download or winget`, async () => {
        const run = await abortedAt(point);
        assert.equal(run.result.aborted, true);
        assert.equal(await exists(winget(run)), false);
        assert.equal(run.calls.filter((call) => call.command === "winget").length, 0, "no winget tool install");
        assert.equal(run.installs.length <= 1, true);
      });
    }

    it("stops after the zip download is aborted: no second download, no extraction, no install", async () => {
      const run = await abortedAt("zip");
      assert.deepEqual(run.events.filter((event) => event.startsWith("download")), ["download DesktopAppInstaller_Dependencies.zip"]);
      assert.equal(run.events.includes("expand"), false);
      assert.equal(run.installs.length, 0);
    });

    it("does not cache an aborted preparation: the next install prepares winget again", async () => {
      const run = await abortedAt("bundle");
      const second = await run.environment.install("git");
      assert.equal(run.events.filter((event) => event === "build").length, 2);
      assert.doesNotMatch(second.failure ?? "", /winget 安裝失敗/);
    });
  });

  it("does not report a preparation when winget is not prepared", async () => {
    const { system } = fakeSystem({ winget: { output: "ok" } });
    const preparation: unknown[] = [];
    await createWindowsEnvironment(system).install("git", undefined, undefined, (progress) => preparation.push(progress));
    assert.deepEqual(preparation, []);
  });
});
