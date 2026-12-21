// The Local Tools that a Device answers for a Remote Agent (ADR 0013).
// A tool that is not built yet answers `unknown_tool`.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { LocalToolHandler, LocalToolReply, Refusal } from "./deviceConnection";
import { lineChanges } from "./lineChanges";
import { bashTool } from "./localCommands";
import { askApproval, autoApprovalException, type ApprovalRequest, type Approver } from "./localToolApproval";
import { listMyTools, useMyTool } from "./myTools";
import { notFoundRefusal, resolveLocalPath, type LocalPath } from "./projectPath";
import { createRemoteAgentLog, type LogCall, type RemoteAgentLog } from "./remoteAgentLog";
import { hasPrivateKey, isInWhollySecretFolder, isSecretPath, SECRET_CONTENT_HIDDEN, secretFileRefusal, whollySecretFolderRefusal } from "./secretFile";
import { saveImage } from "./saveImage";
import { envWithRegistryPath } from "./systemPath";
import { VCSTAGE_ANSWER_TIMEOUT_MS, VCSTAGE_RUN_TIMEOUT_MS } from "./vcstageConnection";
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
  /** Decides each Local Tool Approval (`write_file`, `bash`, image save, `use_my_tool`, a read outside the Project Folder). */
  approver: Approver;
  /** Records the calls of the Remote Agent in this VansPod run and runs `bash` commands. Without it, a private one is used. */
  log?: RemoteAgentLog;
  /** The longest wait for an answer of VCStage that runs no tool of the student. Tests make it short. */
  vcstageAnswerTimeoutMs?: number;
  /** The longest wait for a tool of the student to run. Tests make it short. */
  vcstageRunTimeoutMs?: number;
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

/** What a Local Tool that needs a Project Folder may use besides its arguments. `call` is its entry in the Remote Agent Log. */
export type ToolContext = { approver: Approver; call: LogCall; gitBash(): Promise<string | undefined>; vcstageAnswerTimeoutMs: number; vcstageRunTimeoutMs: number };

/**
 * A Local Tool that runs only when a Project Folder is chosen. A relative path and `bash` start at the
 * Project Folder; `list_files`, `read_file`, and `write_file` can also use the rest of the computer (ADR 0016).
 */
type ProjectTool = (projectFolder: string, args: Record<string, unknown>, signal: AbortSignal, context: ToolContext) => Promise<LocalToolReply>;

/**
 * Resolves the path of a `list_files`, `read_file`, or `write_file` call. A path outside the Project Folder
 * gets the 「專案資料夾外」 mark and its full path in the Remote Agent Log, whatever the call ends with.
 */
async function resolveCallPath(projectFolder: string, requested: unknown, context: ToolContext): Promise<LocalPath | Refusal> {
  const target = await resolveLocalPath(projectFolder, requested);
  if (target.ok && !target.inside) context.call.outside(target.display);
  return target;
}

const NOT_READ = "沒有讀取";

/**
 * A read outside the Project Folder waits for a Local Tool Approval (ADR 0016); inside, it needs none.
 * The tool asks before it looks at the path, so a denied read says nothing about what is there.
 */
async function approveRead(tool: "list_files" | "read_file", target: LocalPath, projectFolder: string, signal: AbortSignal, context: ToolContext): Promise<Refusal | undefined> {
  if (target.inside) return undefined;
  const title = tool === "read_file" ? `讀取檔案 ${target.display}` : `列出資料夾 ${target.display}`;
  return askApproval(context.approver, { tool, title, body: target.display, target: target.display, folder: projectFolder, outside: true }, signal, NOT_READ);
}

async function listFiles(projectFolder: string, args: Record<string, unknown>, signal: AbortSignal, context: ToolContext): Promise<LocalToolReply> {
  const target = await resolveCallPath(projectFolder, args.path ?? ".", context);
  if (!target.ok) return target;
  // A folder that is wholly secret, or a folder in one, is not listed (ADR 0016). A normal folder still shows Secret File names.
  if (isInWhollySecretFolder(target.absolute)) return whollySecretFolderRefusal(target.display);
  const refusal = await approveRead("list_files", target, projectFolder, signal, context);
  if (refusal) return refusal;
  if (!target.exists) return notFoundRefusal(target);
  if (!(await fs.stat(target.absolute)).isDirectory()) {
    return { ok: false, error: "invalid_arguments", message: `「${target.display}」是檔案，不是資料夾。請用 read_file 讀取它。` };
  }
  const { entries, truncated } = await topLevelEntries(target.absolute);
  return { ok: true, result: truncated ? { path: target.display, entries, truncated: true } : { path: target.display, entries } };
}

export const MAX_READ_CHARS = 30_000;
// A UTF-8 character has at most 4 bytes, so this many bytes always hold MAX_READ_CHARS characters.
const MAX_READ_BYTES = MAX_READ_CHARS * 4;

async function readFile(projectFolder: string, args: Record<string, unknown>, signal: AbortSignal, context: ToolContext): Promise<LocalToolReply> {
  const target = await resolveCallPath(projectFolder, args.path, context);
  if (!target.ok) return target;
  if (isSecretPath(target.display) || isSecretPath(target.absolute)) return secretFileRefusal(target.display);
  const refusal = await approveRead("read_file", target, projectFolder, signal, context);
  if (refusal) return refusal;
  if (!target.exists) return notFoundRefusal(target);
  const stat = await fs.stat(target.absolute);
  if (stat.isDirectory()) {
    return { ok: false, error: "invalid_arguments", message: `「${target.display}」是資料夾，不是檔案。請用 list_files 看裡面有什麼。` };
  }
  const file = await fs.open(target.absolute, "r");
  let bytes: Buffer;
  try {
    const buffer = Buffer.alloc(Math.min(stat.size, MAX_READ_BYTES));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    bytes = buffer.subarray(0, bytesRead);
  } finally { await file.close(); }
  if (bytes.includes(0)) {
    return { ok: false, error: "failed", message: `「${target.display}」不是文字檔，read_file 只能讀取文字檔。` };
  }
  const text = new TextDecoder("utf-8").decode(bytes);
  if (hasPrivateKey(text)) return secretFileRefusal(target.display);
  const chars = Array.from(text);
  const truncated = chars.length > MAX_READ_CHARS || stat.size > bytes.length;
  if (!truncated) return { ok: true, result: { path: target.display, content: text, truncated: false } };
  return {
    ok: true,
    result: {
      path: target.display,
      content: chars.slice(0, MAX_READ_CHARS).join(""),
      truncated: true,
      note: `檔案太長，只回傳前 ${MAX_READ_CHARS.toLocaleString("en-US")} 個字元（檔案共 ${stat.size} 位元組）。`,
    },
  };
}

const NOT_WRITTEN = "沒有寫入檔案";

async function writeFile(projectFolder: string, args: Record<string, unknown>, signal: AbortSignal, context: ToolContext): Promise<LocalToolReply> {
  if (typeof args.content !== "string") return { ok: false, error: "invalid_arguments", message: "content 必須是要寫入的文字。" };
  const content = args.content;
  const target = await resolveCallPath(projectFolder, args.path, context);
  if (!target.ok) return target;
  let title = `寫入新檔案 ${target.display}`;
  let body = content;
  let before: string | undefined;
  if (target.exists) {
    if ((await fs.stat(target.absolute)).isDirectory()) {
      return { ok: false, error: "invalid_arguments", message: `「${target.display}」是資料夾，不能寫成檔案。` };
    }
    const old = await fs.readFile(target.absolute);
    title = `修改檔案 ${target.display}`;
    before = old.includes(0) ? undefined : old.toString("utf8");
    body = before === undefined
      ? `（原本不是文字檔，整個檔案會換成下面的內容）\n${content}`
      : lineChanges(before, content);
  }
  const contents = before === undefined ? [content] : [content, before];
  const request: ApprovalRequest = {
    tool: "write_file", title, body, target: target.display, absolute: target.absolute, folder: projectFolder, contents,
    ...(target.inside ? {} : { outside: true }),
  };
  // The student decides by the path: the content of a Secret File is not shown and not in the Remote Agent Log.
  if (autoApprovalException(request) === "secret_file") {
    request.body = `${target.display}\n${SECRET_CONTENT_HIDDEN}`;
    context.call.touchesSecretFile();
  } else {
    context.call.wrote(content, before, !target.exists);
  }
  const refusal = await askApproval(context.approver, request, signal, NOT_WRITTEN);
  if (refusal) return refusal;
  // Resolve again: a link may have changed while the student decided. Write only where the student approved.
  const now = await resolveLocalPath(projectFolder, args.path);
  if (!now.ok) return now;
  if (now.absolute !== target.absolute) {
    return { ok: false, error: "failed", message: `「${target.display}」在學生確認時改到了別的位置，${NOT_WRITTEN}。` };
  }
  try {
    await fs.mkdir(path.dirname(now.absolute), { recursive: true });
    await fs.writeFile(now.absolute, content, "utf8");
  } catch (error) {
    return { ok: false, error: "failed", message: `無法寫入「${now.display}」：${error instanceof Error ? error.message : "原因不明"}。` };
  }
  return { ok: true, result: { path: now.display, created: !now.exists } };
}

/** Add a Project Folder tool here. */
const PROJECT_TOOLS: Record<string, ProjectTool> = {
  list_files: listFiles,
  read_file: readFile,
  write_file: writeFile,
  bash: bashTool,
  save_image: saveImage,
  list_my_tools: listMyTools,
  use_my_tool: useMyTool,
};

/** The path, the command, or the name of the My Tool of a call, for the Remote Agent Log. */
function callTarget(tool: string, args: Record<string, unknown>): string {
  const text = (value: unknown) => typeof value === "string" ? value : "";
  if (tool === "bash") return text(args.command);
  if (tool === "list_files") return text(args.path ?? ".");
  if (tool === "save_image") return `images/${text(args.file_name)}`;
  if (tool === "local_status" || tool === "list_my_tools") return "";
  if (tool === "use_my_tool") return text(args.tool_name);
  return text(args.path);
}

export function createLocalTools(options: LocalToolsOptions): LocalToolHandler {
  const log = options.log ?? createRemoteAgentLog();
  // vans-mcp-server reads the list by itself, and often. That is not a call of the Remote Agent, so its entry
  // goes to a log that nobody sees (ADR 0019). Each other tool ignores the mark: its call is always in the log.
  const logFor = (tool: string, listRefresh: boolean) => listRefresh && tool === "list_my_tools" ? createRemoteAgentLog() : log;
  return (tool, args, signal, listRefresh) => logFor(tool, listRefresh).record(tool, callTarget(tool, args), async call => {
    if (tool === "local_status") return localStatus(options);
    const projectTool = Object.hasOwn(PROJECT_TOOLS, tool) ? PROJECT_TOOLS[tool] : undefined;
    if (projectTool) {
      const folder = options.projectFolder();
      if (!folder) return { ok: false, error: "no_project_folder", message: NO_PROJECT_FOLDER_NOTE };
      // The entry keeps how each Local Tool Approval ended.
      const approver: Approver = { request: (request, abort) => call.ask(options.approver, request, abort) };
      return projectTool(folder, args, signal, {
        approver, call, gitBash: () => options.system.gitBash(),
        vcstageAnswerTimeoutMs: options.vcstageAnswerTimeoutMs ?? VCSTAGE_ANSWER_TIMEOUT_MS,
        vcstageRunTimeoutMs: options.vcstageRunTimeoutMs ?? VCSTAGE_RUN_TIMEOUT_MS,
      });
    }
    return { ok: false, error: "unknown_tool", message: `這台電腦的 VansPod 不認識工具「${tool}」，請更新 VansPod。` };
  });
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
