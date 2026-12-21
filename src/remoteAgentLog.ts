// Remote Agent Log (GLOSSARY): the Local Tool calls of the Remote Agent in this VansPod run, with the reply
// that it received and how the call was approved. Only memory, like Prompt Capture. A `list_my_tools` call
// that vans-mcp-server makes by itself is not in it (ADR 0019).
// It replaces the Command Log, and it still stops a running `bash` command.
import type { LocalToolError, LocalToolReply } from "./deviceConnection";
import { BASH_TIMEOUT_MS, runBashCommand } from "./localCommands";
import type { ApprovalOutcome, ApprovalRequest, Approver } from "./localToolApproval";

/**
 * How a call was approved. Add a new method here and in APPROVAL_METHOD_LABELS.
 * "auto": Auto Approval approved it without the student (ADR 0014).
 * "refused": VansPod refused the call (no Project Folder, Secret File, outside the folder, the switch off).
 * "cancelled": the Remote Agent cancelled the call while it waited for the student, or the student stopped it in VCStage.
 */
export type ApprovalMethod = "none" | "approved" | "denied" | "timeout" | "auto" | "refused" | "cancelled";

export const APPROVAL_METHOD_LABELS: Record<ApprovalMethod, string> = {
  none: "不需確認",
  approved: "你允許了",
  denied: "你拒絕了",
  timeout: "時間到",
  auto: "自動允許",
  refused: "VansPod 拒絕",
  cancelled: "Agent 取消了",
};

/** The approval method for how a Local Tool Approval ended. */
export function approvalMethod(outcome: ApprovalOutcome): ApprovalMethod {
  return outcome === "access_off" ? "refused" : outcome;
}

/**
 * - waiting: it waits for a Local Tool Approval. running: it runs.
 * - done: it worked (`bash`: exit code 0). error: it failed, `bash` ended with another exit code, or VCStage answered `ok: false`.
 * - denied: the student denied it, or the time to decide ran out. refused: it did not run, because VansPod refused it or the Agent cancelled it.
 * - timed_out, stopped: a `bash` command that VansPod or the student stopped.
 */
export type LogEntryState = "waiting" | "running" | "done" | "error" | "denied" | "refused" | "timed_out" | "stopped";

export type RemoteAgentLogEntry = {
  id: string;
  /** The Local Tool name, for example "read_file". */
  tool: string;
  /** The path, the command, or the name of the My Tool; "" for `local_status` and `list_my_tools`. */
  target: string;
  /** Milliseconds since 1970. */
  startedAt: number;
  endedAt?: number;
  state: LogEntryState;
  approval: ApprovalMethod;
  /** `bash` only: the exit code when the command ended by itself. */
  exitCode?: number;
  /** The reply that the Remote Agent received, without the output of `bash` or the result of a My Tool when `secret` is true. Not there while the call runs. */
  reply?: LocalToolReply;
  /** `write_file` only: the content to write, and the old text of a changed text file. Not there when `secret` is true. */
  written?: { content: string; before?: string; created: boolean };
  /** `use_my_tool` only: one line for each value. With its Chinese name when the check of VCStage passed, else as the Agent sent it. */
  values?: string;
  /** True when the call touches a Secret File. The entry then keeps no content (`write_file`), no output (`bash`) and no result (`use_my_tool`). It still keeps the command and the values. */
  secret?: boolean;
  /** True when the path is outside the Project Folder (ADR 0016). Then `target` is the full path. */
  outside?: boolean;
};

/** What a Local Tool may add to its entry while it runs. */
export type LogCall = {
  /** Sets the target, for example the path that `save_image` picked. */
  target(target: string): void;
  /** Marks the call as outside the Project Folder, with the full path as its target. */
  outside(fullPath: string): void;
  /** Asks `approver` for a Local Tool Approval. The entry waits, then keeps how it was approved. */
  ask(approver: Approver, request: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalOutcome>;
  /** `write_file`: the content to write, and the old text when the file exists and is text. */
  wrote(content: string, before: string | undefined, created: boolean): void;
  /** The call touches a Secret File: sets `secret` of the entry. */
  touchesSecretFile(): void;
  /** `use_my_tool`: the values of the call. A second call replaces the first. */
  filledIn(values: string): void;
  /** `bash`: runs one approved command for this entry. The page can stop it. */
  runBash(bash: string, command: string, folder: string, signal: AbortSignal): Promise<LocalToolReply>;
};

export type RemoteAgentLog = {
  /** The newest entry first. */
  list(): RemoteAgentLogEntry[];
  /** How many older entries were dropped to keep at most MAX_LOG_ENTRIES. */
  dropped(): number;
  /** Stops a running `bash` command. False when it does not run. */
  stop(id: string): boolean;
  /** Called each time an entry is added or changes. Returns the unsubscribe function. */
  subscribe(listener: () => void): () => void;
  /** Records one Local Tool call, from the start to the reply that the Remote Agent receives. It never throws. */
  record(tool: string, target: string, call: (entry: LogCall) => Promise<LocalToolReply>): Promise<LocalToolReply>;
};

export const MAX_LOG_ENTRIES = 200;
/** The longest text that an entry keeps, the same as the longest text that a Local Tool replies. */
export const MAX_LOG_TEXT = 30_000;

const REFUSALS: LocalToolError[] = ["no_project_folder", "outside_project_folder", "secret_file", "unknown_tool"];

function cutText(text: string): string {
  const chars = Array.from(text);
  return chars.length <= MAX_LOG_TEXT ? text : `${chars.slice(0, MAX_LOG_TEXT).join("")}\n…（內容太長，紀錄只保留前 ${MAX_LOG_TEXT.toLocaleString("en-US")} 個字元。）`;
}

/** The reply without the output of a `bash` command, or the result and the message of a My Tool. The exit code and the notes stay. */
function withoutOutput(reply: LocalToolReply): LocalToolReply {
  if (!reply.ok) return reply;
  const { stdout: _stdout, stderr: _stderr, result: _result, message: _message, ...result } = reply.result as Record<string, unknown>;
  return { ok: true, result };
}

/** The state of an entry that ended with `reply`. */
function endState(entry: RemoteAgentLogEntry, reply: LocalToolReply): LogEntryState {
  if (entry.approval === "denied" || entry.approval === "timeout") return "denied";
  if (entry.approval === "refused" || entry.approval === "cancelled") return "refused";
  if (!reply.ok) return "error";
  if (entry.tool === "bash") {
    const result = reply.result as Record<string, unknown>;
    if (result.timed_out) return "timed_out";
    if (result.stopped) return "stopped";
    return result.exit_code === 0 ? "done" : "error";
  }
  // Only an answer of VCStage has its own `ok` in the result (ADR 0019).
  if ((reply.result as { ok?: unknown } | null)?.ok === false) return "error";
  return "done";
}

export function createRemoteAgentLog(options: { bashTimeoutMs?: number } = {}): RemoteAgentLog {
  const bashTimeoutMs = options.bashTimeoutMs ?? BASH_TIMEOUT_MS;
  const entries: RemoteAgentLogEntry[] = [];
  const running = new Map<string, () => void>();
  const listeners = new Set<() => void>();
  let dropped = 0;
  let nextId = 0;

  const notify = () => {
    for (const listener of [...listeners]) {
      try { listener(); } catch { /* one listener must not stop the others */ }
    }
  };

  return {
    list: () => entries.map(entry => ({ ...entry })).reverse(),
    dropped: () => dropped,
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
    async record(tool, target, call) {
      const entry: RemoteAgentLogEntry = { id: `log-${++nextId}`, tool, target: cutText(target), startedAt: Date.now(), state: "running", approval: "none" };
      entries.push(entry);
      if (entries.length > MAX_LOG_ENTRIES) dropped += entries.splice(0, entries.length - MAX_LOG_ENTRIES).length;
      notify();
      const logCall: LogCall = {
        target(next) { entry.target = cutText(next); notify(); },
        outside(fullPath) { entry.target = cutText(fullPath); entry.outside = true; notify(); },
        async ask(approver, request, signal) {
          entry.state = "waiting";
          notify();
          const outcome = await approver.request(request, signal);
          entry.approval = approvalMethod(outcome);
          entry.state = "running";
          notify();
          return outcome;
        },
        wrote(content, before, created) {
          entry.written = { content: cutText(content), ...(before === undefined ? {} : { before: cutText(before) }), created };
        },
        touchesSecretFile() { entry.secret = true; },
        filledIn(values) { entry.values = cutText(values); notify(); },
        runBash(bash, command, folder, signal) {
          entry.state = "running";
          return runBashCommand(bash, command, folder, signal, {
            timeoutMs: bashTimeoutMs,
            stoppable(stop) { running.set(entry.id, stop); notify(); },
            ended(end) {
              running.delete(entry.id);
              if (end.exitCode !== undefined) entry.exitCode = end.exitCode;
            },
          });
        },
      };
      let reply: LocalToolReply;
      try { reply = await call(logCall); }
      // The same answer that the Device connection sends for a Local Tool that throws.
      catch (error) { reply = { ok: false, error: "failed", message: `本機工具失敗：${error instanceof Error ? error.message : "原因不明"}。` }; }
      running.delete(entry.id);
      entry.reply = entry.secret ? withoutOutput(reply) : reply;
      entry.endedAt = Date.now();
      if (!reply.ok && entry.approval === "none" && REFUSALS.includes(reply.error)) entry.approval = "refused";
      entry.state = endState(entry, reply);
      notify();
      return reply;
    },
  };
}
