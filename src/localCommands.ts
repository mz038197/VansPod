// The `bash` Local Tool (ADR 0013): one command in Git Bash, from the Project Folder, after a
// Local Tool Approval. Each command that ran is kept in a Command Log for this VansPod run only,
// like Prompt Capture. The page lists it and can stop a running command.
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LocalToolReply } from "./deviceConnection";
import { killTree } from "./commandRunner";
import { askApproval, type Approver } from "./localToolApproval";
import { envWithRegistryPath } from "./systemPath";

export const BASH_TIMEOUT_MS = 60_000;
/** About this many characters of standard output and standard error together reach the agent. */
export const MAX_OUTPUT_CHARS = 30_000;
// A UTF-8 character has at most 4 bytes. Keep this many bytes from the start and from the end.
const KEEP_BYTES = MAX_OUTPUT_CHARS * 4;
/** The Command Log keeps the newest commands only. */
const MAX_RECORDS = 200;

export type CommandState = "running" | "exited" | "timed_out" | "stopped" | "failed";

/** One command that ran, for the page. */
export type CommandRecord = {
  id: string;
  command: string;
  folder: string;
  /** Milliseconds since 1970. */
  startedAt: number;
  endedAt?: number;
  state: CommandState;
  /** The exit code when it ended by itself. */
  exitCode?: number;
};

/** The commands that ran in this VansPod run. Nothing is saved to disk. */
export type CommandLog = {
  /** The newest command first. */
  list(): CommandRecord[];
  /** Stops a running command. False when it is not running. */
  stop(id: string): boolean;
  /** Called each time a command starts or ends. Returns the unsubscribe function. */
  subscribe(listener: () => void): () => void;
  /** Runs one approved command and records it. */
  run(bash: string, command: string, folder: string, signal: AbortSignal): Promise<LocalToolReply>;
};

type Collected = { head: Buffer[]; headBytes: number; tail: Buffer[]; tailBytes: number; total: number };

function collector(): Collected {
  return { head: [], headBytes: 0, tail: [], tailBytes: 0, total: 0 };
}

function collect(into: Collected, chunk: Buffer): void {
  into.total += chunk.length;
  if (into.headBytes < KEEP_BYTES) {
    const part = chunk.subarray(0, KEEP_BYTES - into.headBytes);
    into.head.push(part);
    into.headBytes += part.length;
    chunk = chunk.subarray(part.length);
  }
  if (chunk.length === 0) return;
  into.tail.push(chunk);
  into.tailBytes += chunk.length;
  while (into.tail.length > 1 && into.tailBytes - into.tail[0]!.length >= KEEP_BYTES) into.tailBytes -= into.tail.shift()!.length;
}

/** The text of a stream, and its length in characters when nothing was dropped in the middle. */
function streamText(from: Collected): string[] {
  const head = Array.from(new TextDecoder("utf-8").decode(Buffer.concat(from.head)));
  if (from.tailBytes === 0) return head;
  let tail = Buffer.concat(from.tail);
  if (tail.length > KEEP_BYTES) tail = tail.subarray(tail.length - KEEP_BYTES);
  // Bytes between the head and the tail were not kept; mark the gap with an empty slot.
  const gap = from.total > from.headBytes + tail.length;
  return [...head, ...(gap ? [""] : []), ...Array.from(new TextDecoder("utf-8").decode(tail))];
}

/** Keeps the start and the end, which usually holds the error, and marks the cut. */
function cut(chars: string[], keep: number): { text: string; cut: boolean } {
  const missing = chars.includes("");
  if (!missing && chars.length <= keep) return { text: chars.join(""), cut: false };
  const front = Math.ceil(keep / 2);
  const back = keep - front;
  const omitted = missing ? "很多" : String(chars.length - keep);
  return { text: `${chars.slice(0, front).join("")}\n…（輸出太長，中間省略了 ${omitted} 個字元）…\n${chars.slice(chars.length - back).join("")}`, cut: true };
}

/** Shares MAX_OUTPUT_CHARS between the two streams; a short stream keeps all of its text. */
function shareOutput(stdout: string[], stderr: string[]) {
  const errorKeep = Math.min(stderr.length, Math.max(MAX_OUTPUT_CHARS - stdout.length, MAX_OUTPUT_CHARS / 3));
  const out = cut(stdout, MAX_OUTPUT_CHARS - errorKeep);
  const err = cut(stderr, errorKeep);
  return { stdout: out.text, stderr: err.text, truncated: out.cut || err.cut };
}

// Bash writes its own pid first. Without job control, every process that the command starts
// stays in that process group, so `kill -- -pid` ends them all, also after a parent has exited.
const RUN_SCRIPT = `echo $$ > "$VANSPOD_BASH_PID_FILE"; unset VANSPOD_BASH_PID_FILE; eval "$VANSPOD_BASH_COMMAND"`;

/**
 * Ends the command and everything it started. Git Bash forks do not keep the Windows parent link,
 * so the Windows process tree alone can miss a running program. Kill the Bash process group first.
 */
function stopProcesses(bash: string, child: ChildProcess, pidFile: string): void {
  let pid = "";
  try { pid = readFileSync(pidFile, "utf8").trim(); } catch { /* bash has not written it yet */ }
  if (!/^[0-9]+$/.test(pid)) { killTree(child); return; }
  spawn(bash, ["-c", `kill -9 -- -${pid}`], { windowsHide: true, stdio: "ignore" })
    .on("error", () => killTree(child))
    .on("exit", () => killTree(child));
}

export function createCommandLog(options: { timeoutMs?: number } = {}): CommandLog {
  const timeoutMs = options.timeoutMs ?? BASH_TIMEOUT_MS;
  const records: CommandRecord[] = [];
  const running = new Map<string, () => void>();
  const listeners = new Set<() => void>();
  let nextId = 0;

  const notify = () => {
    for (const listener of [...listeners]) {
      try { listener(); } catch { /* one listener must not stop the others */ }
    }
  };

  return {
    list: () => records.map(record => ({ ...record })).reverse(),
    stop(id) {
      const stop = running.get(id);
      if (!stop) return false;
      stop();
      return true;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async run(bash, command, folder, signal) {
      const env = await envWithRegistryPath();
      // From here to the spawn nothing waits, so a listed running command can always be stopped.
      const record: CommandRecord = { id: `command-${++nextId}`, command, folder, startedAt: Date.now(), state: "running" };
      records.push(record);
      if (records.length > MAX_RECORDS) records.splice(0, records.length - MAX_RECORDS);
      const stdout = collector();
      const stderr = collector();
      const ended = await new Promise<{ code?: number; why?: "timed_out" | "stopped" | "cancelled"; error?: string }>(resolve => {
        let why: "timed_out" | "stopped" | "cancelled" | undefined;
        let settled = false;
        // The command and the pid file go in the environment, so no Windows argument quoting or globbing changes them.
        const pidFile = path.join(os.tmpdir(), `vanspod-bash-${process.pid}-${record.id}.pid`);
        const child = spawn(bash, ["-c", RUN_SCRIPT], {
          cwd: folder,
          env: { ...env, VANSPOD_BASH_COMMAND: command, VANSPOD_BASH_PID_FILE: pidFile },
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const finish = (result: { code?: number; error?: string }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener("abort", onCancel);
          running.delete(record.id);
          rmSync(pidFile, { force: true });
          resolve({ ...result, ...(why ? { why } : {}) });
        };
        const end = (reason: "timed_out" | "stopped" | "cancelled") => {
          if (why || settled) return;
          why = reason;
          stopProcesses(bash, child, pidFile);
          // A grandchild can hold the pipes open; do not wait for it forever.
          setTimeout(() => finish({}), 3_000).unref();
        };
        const timer = setTimeout(() => end("timed_out"), timeoutMs);
        const onCancel = () => end("cancelled");
        running.set(record.id, () => end("stopped"));
        signal.addEventListener("abort", onCancel, { once: true });
        if (signal.aborted) onCancel();
        child.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk));
        child.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk));
        child.on("error", error => finish({ error: error.message }));
        child.on("close", code => finish(code === null ? {} : { code }));
        notify();
      });
      record.endedAt = Date.now();
      if (ended.error) {
        record.state = "failed";
        notify();
        return { ok: false, error: "failed", message: `VansPod 無法啟動 Git Bash：${ended.error}。` };
      }
      record.state = ended.why === "timed_out" ? "timed_out" : ended.why ? "stopped" : "exited";
      if (!ended.why && ended.code !== undefined) record.exitCode = ended.code;
      notify();
      const output = shareOutput(streamText(stdout), streamText(stderr));
      const result: Record<string, unknown> = { exit_code: ended.why ? null : ended.code ?? null, stdout: output.stdout, stderr: output.stderr };
      const notes: string[] = [];
      if (ended.why === "timed_out") { result.timed_out = true; notes.push(`指令執行超過 ${Math.round(timeoutMs / 1000)} 秒，VansPod 已停止它。下面是停止前的輸出。`); }
      if (ended.why === "stopped") { result.stopped = true; notes.push("學生在 VansPod 頁面停止了這個指令。下面是停止前的輸出。"); }
      if (ended.why === "cancelled") { result.stopped = true; notes.push("這個呼叫已被取消，VansPod 已停止這個指令。"); }
      if (output.truncated) { result.truncated = true; notes.push(`輸出太長，只回傳開頭和結尾，共約 ${MAX_OUTPUT_CHARS.toLocaleString("en-US")} 個字元。`); }
      if (notes.length > 0) result.note = notes.join(" ");
      return { ok: true, result };
    },
  };
}

const NOT_RUN = "沒有執行";

/** The `bash` Local Tool. `gitBash` finds Git Bash; `commands` runs and records the command. */
export async function bashTool(
  projectFolder: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  context: { approver: Approver; commands: CommandLog; gitBash(): Promise<string | undefined> },
): Promise<LocalToolReply> {
  if (typeof args.command !== "string" || args.command.trim() === "") {
    return { ok: false, error: "invalid_arguments", message: "command 必須是要在 Git Bash 執行的指令。" };
  }
  const command = args.command;
  const bash = await context.gitBash();
  if (!bash) {
    return { ok: false, error: "failed", message: `這台電腦找不到 Git Bash，${NOT_RUN}。請學生在 VansPod 的「環境安裝」安裝 Git。` };
  }
  const refusal = await askApproval(context.approver, { tool: "bash", title: "在 Git Bash 執行指令", body: command, folder: projectFolder }, signal, NOT_RUN);
  if (refusal) return refusal;
  return context.commands.run(bash, command, projectFolder, signal);
}
