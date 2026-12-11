import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createWindowsEnvironment, type EnvironmentSystem, type RunResult } from "../windowsEnvironment";
import { loadWingetCases, type WingetCase } from "./readinessCases";

/** 共用 winget 案例（ADR-0018）：Host Setup 的引擎測試讀同一份檔，只改一邊的規則另一邊會失敗。 */
describe("Shared winget preparation cases (Environment Install)", () => {
  const cases = loadWingetCases();

  it("has the cases of the winget rules", () => {
    assert.ok(cases.length >= 8);
    assert.ok(cases.some((item) => item.build === 17763 && item.expected.prepared), "build equal to the minimum");
    assert.ok(cases.some((item) => item.build < 17763 && !item.expected.prepared), "build below the minimum");
  });

  for (const item of cases) {
    it(item.name, async () => {
      const { prepared, wingetCalls, log } = await run(item);
      assert.equal(prepared, item.expected.prepared);
      if (item.expected.reasonKeyword !== undefined) {
        assert.ok(log.includes(item.expected.reasonKeyword), `log「${log}」應包含「${item.expected.reasonKeyword}」`);
      }
      assert.equal(wingetCalls > 0, item.expected.prepared, "winget runs the tool install only when winget is prepared");
    });
  }
});

/** 在沒有 winget 的假系統安裝 Git，回傳 winget 是否準備好、winget 指令的次數與紀錄檔文字。 */
async function run(item: WingetCase) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vanspod-winget-cases-"));
  let installed = false;
  let wingetCalls = 0;
  const system: EnvironmentSystem = {
    async run(command, args): Promise<RunResult> {
      const base = { exitCode: 0, output: "", notFound: false, timedOut: false, aborted: false };
      if (command === "winget") { wingetCalls++; return { ...base, output: "ok" }; }
      if (command === "powershell.exe") {
        const destination = /-DestinationPath '((?:[^']|'')*)'/.exec(args.join(" "))![1].replace(/''/g, "'");
        for (const name of ["VCLibs", "VCLibs.UWPDesktop", "UI.Xaml"]) {
          await fs.mkdir(path.join(destination, "x64"), { recursive: true });
          await fs.writeFile(path.join(destination, "x64", `${name}.x64.appx`), "appx");
        }
        return base;
      }
      return { ...base, notFound: true };
    },
    async download(_url, destination) {
      if (item.download === "fail") throw new Error("連線中斷");
      await fs.writeFile(destination, "data");
    },
    async signature(file) {
      return path.basename(file).endsWith(".msixbundle") ? item.bundleSignature : { status: "Valid", subject: "CN=Microsoft Corporation, O=Microsoft Corporation, C=US" };
    },
    async fetchJson() { return { status: 503, body: undefined }; },
    async wingetAvailable() { return installed; },
    async windowsBuild() { return item.build; },
    async installWingetPackage() {
      if (item.install === "fail") return { ok: false, error: "0x80073CF3" };
      installed = item.wingetAfterInstall;
      return { ok: true };
    },
    async openFolder() {},
    async start() {},
  };
  const environment = createWindowsEnvironment(system, { managementDirectory: root, env: { PROCESSOR_ARCHITECTURE: "AMD64" }, retryDelayMs: 0 });
  const log = await environment.startLog();
  await environment.install("git");
  const names = await fs.readdir(log.folder);
  const text = (await Promise.all(names.map((name) => fs.readFile(path.join(log.folder, name), "utf8")))).join("\n");
  return { prepared: wingetCalls > 0, wingetCalls, log: text };
}
