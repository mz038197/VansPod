import { readFileSync } from "node:fs";
import path from "node:path";
import type { FakeCheck } from "./hostSetupEngine";

/**
 * 共用就緒測試案例：Environment Install 與 Host Setup 的引擎測試讀同一份檔（ADR-0018）。
 * 結構說明在檔案的 $comment。這個檔案沒有 .test，不會被當成測試執行。
 */
export type Tool = "git" | "node" | "pwsh" | "gh" | "vscode" | "uv" | "vanspod";
export type ReadinessState = "ready" | "needsRepair" | "missing";
export type ReadinessCase = {
  name: string;
  tool: Tool;
  checks: FakeCheck[];
  expected: { state: ReadinessState; version?: string; reasonKeyword?: string };
};

export const READINESS_CASES = path.join(__dirname, "../../src/test/fixtures/environment-readiness-cases.json");

export function loadReadinessCases(): ReadinessCase[] {
  return (JSON.parse(readFileSync(READINESS_CASES, "utf8")) as { cases: ReadinessCase[] }).cases;
}
