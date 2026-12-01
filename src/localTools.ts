// The Local Tools that a Device answers for Agent Builder (ADR 0013).
// This ticket has `local_status`. Every other tool name is `unknown_tool` until it is built.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { LocalToolHandler, LocalToolReply } from "./deviceConnection";
import { envWithRegistryPath } from "./systemPath";
import { resolveCommand, windowsEnvironmentSystem } from "./windowsEnvironmentSystem";

/** What `local_status` asks the computer. Tests replace it. */
export type LocalSystem = {
  /** The operating system, for example "Windows 11 (10.0.26300, x64)". */
  os(): string;
  /** The full path of Git Bash, or undefined when it is not installed. */
  gitBash(): Promise<string | undefined>;
  /** The `python --version` text, or undefined when Python does not run. */
  python(): Promise<string | undefined>;
};

export type LocalToolsOptions = {
  /** The Project Folder that is chosen now, or undefined. */
  projectFolder(): string | undefined;
  system: LocalSystem;
};

const MAX_ENTRIES = 200;
export const NO_PROJECT_FOLDER_NOTE = "學生還沒有在 VansPod 選擇專案資料夾。請學生打開 VansPod，按「選擇專案資料夾」。";

type Entry = { name: string; type: "folder" | "file" };

async function topLevelEntries(folder: string): Promise<{ entries: Entry[]; truncated: boolean }> {
  const found = await fs.readdir(folder, { withFileTypes: true });
  const entries: Entry[] = found
    .map(entry => ({ name: entry.name, type: entry.isDirectory() ? "folder" as const : "file" as const }))
    .sort((a, b) => a.type === b.type ? a.name.localeCompare(b.name, "en", { sensitivity: "base" }) : a.type === "folder" ? -1 : 1);
  return { entries: entries.slice(0, MAX_ENTRIES), truncated: entries.length > MAX_ENTRIES };
}

async function localStatus(options: LocalToolsOptions): Promise<LocalToolReply> {
  const [bash, python] = await Promise.all([options.system.gitBash(), options.system.python()]);
  const result: Record<string, unknown> = {
    os: options.system.os(),
    shell: bash ? { name: "Git Bash", available: true, path: bash } : { name: "Git Bash", available: false },
  };
  const folder = options.projectFolder();
  if (!folder) {
    result.project_folder = null;
    result.project_folder_note = NO_PROJECT_FOLDER_NOTE;
  } else {
    result.project_folder = folder;
    try {
      const { entries, truncated } = await topLevelEntries(folder);
      result.entries = entries;
      if (truncated) result.entries_truncated = true;
    } catch {
      result.project_folder_note = "VansPod 讀不到這個專案資料夾，它可能已被移動或刪除。";
    }
  }
  result.python = python ?? null;
  return { ok: true, result };
}

export function createLocalTools(options: LocalToolsOptions): LocalToolHandler {
  return async tool => {
    if (tool === "local_status") return localStatus(options);
    return { ok: false, error: "unknown_tool", message: `這台電腦的 VansPod 不認識工具「${tool}」，請更新 VansPod。` };
  };
}

function osName(): string {
  const release = os.release();
  if (process.platform === "win32") {
    const build = Number(release.split(".")[2]);
    return `Windows ${build >= 22000 ? "11" : "10"} (${release}, ${os.arch()})`;
  }
  return `${process.platform === "darwin" ? "macOS" : process.platform} (${release}, ${os.arch()})`;
}

/** Git Bash is `bin\bash.exe` in Git's install folder (git.exe is in `cmd\` or `mingw64\bin\`). */
export async function findGitBash(): Promise<string | undefined> {
  const env = await envWithRegistryPath();
  if (process.platform !== "win32") return resolveCommand("bash", env);
  const git = await resolveCommand("git", env);
  const gitFolders = git ? [path.dirname(path.dirname(git)), path.dirname(path.dirname(path.dirname(git)))] : [];
  // process.env, not the copied env: only process.env reads Windows names in any case.
  const programs = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs")]
    .filter((folder): folder is string => Boolean(folder))
    .map(folder => path.join(folder, "Git"));
  const candidates = [...gitFolders, ...programs].map(folder => path.join(folder, "bin", "bash.exe"));
  for (const candidate of candidates) {
    try { if ((await fs.stat(candidate)).isFile()) return candidate; } catch { /* next one */ }
  }
  return undefined;
}

async function pythonVersion(): Promise<string | undefined> {
  const tries: Array<[string, string[]]> = process.platform === "win32"
    ? [["python", ["--version"]], ["py", ["-3", "--version"]]]
    : [["python3", ["--version"]], ["python", ["--version"]]];
  for (const [command, args] of tries) {
    const result = await windowsEnvironmentSystem.run(command, args, { timeoutMs: 10_000 });
    const output = result.output.trim();
    if (result.exitCode === 0 && /^Python \d+\.\d+/.test(output)) return output.split(/\r?\n/)[0];
  }
  return undefined;
}

export const localSystem: LocalSystem = { os: osName, gitBash: findGitBash, python: pythonVersion };
