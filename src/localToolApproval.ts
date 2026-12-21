// Local Tool Approval (ADR 0013): a Local Tool that changes the computer, uses a My Tool (ADR 0019),
// or reads outside the Project Folder (ADR 0016), waits for the student.
// Tools ask an Approver. The real Approver is the approval queue in this file; tests use a fake one.
import type { Refusal } from "./deviceConnection";
import { commandNamesSecretFile, hasPrivateKey, isSecretPath } from "./secretFile";

/** The Local Tools that need a Local Tool Approval. `list_files` and `read_file` need one only outside the Project Folder (ADR 0016). */
export type ApprovalTool = "write_file" | "bash" | "save_image" | "list_files" | "read_file" | "use_my_tool";

export type ApprovalRequest = {
  /** The Local Tool that asks. */
  tool: ApprovalTool;
  /** One line, for example "寫入新檔案 src/main.py". */
  title: string;
  /** The exact change in full: the content, the changed lines, or the command. For a `write_file` to a Secret File, only the path and a sentence. */
  body: string;
  /** What the Auto Approval Exception rules check: the path (`write_file`, `save_image`, `list_files`, `read_file`) or the command (`bash`). For `use_my_tool` it is the name of the My Tool, and no rule checks it (ADR 0019). */
  target: string;
  /** `write_file` only: the full path on the disk. The Secret File check reads it with `target`, also when `target` is a path from the Project Folder. */
  absolute?: string;
  /** The Project Folder the tool works in. */
  folder: string;
  /** `list_files`, `read_file`, `write_file`: true when the path is outside the Project Folder. The student sees 「專案資料夾外」. */
  outside?: boolean;
  /** `write_file` only: the text it writes and the text it replaces. The Secret File check reads them. */
  contents?: string[];
};

/** The mark of a path outside the Project Folder, on the Approval Popup, the page and the Remote Agent Log. */
export const OUTSIDE_PROJECT_FOLDER_LABEL = "專案資料夾外";

/**
 * How an approval ended. Only "approved" and "auto" let the tool continue.
 * "auto": Auto Approval approved it without the student (ADR 0014).
 * "access_off": Local Tool Access was turned off. "cancelled": the relay cancelled the call, or the student stopped it in VCStage (use_my_tool).
 */
export type ApprovalOutcome = "approved" | "auto" | "denied" | "timeout" | "access_off" | "cancelled";

export interface Approver {
  /** Waits for the student's decision. It settles "cancelled" when `signal` aborts. */
  request(request: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalOutcome>;
}

/**
 * Asks `approver` and turns anything but approval into the reply for the agent.
 * `notDone` says what did not happen, for example "沒有寫入檔案".
 */
export async function askApproval(approver: Approver, request: ApprovalRequest, signal: AbortSignal, notDone: string): Promise<Refusal | undefined> {
  const outcome = await approver.request(request, signal);
  return outcome === "approved" || outcome === "auto" ? undefined : approvalRefusal(outcome, notDone);
}

export function approvalRefusal(outcome: Exclude<ApprovalOutcome, "approved" | "auto">, notDone: string): Refusal {
  if (outcome === "timeout") return { ok: false, error: "approval_timeout", message: `學生在 ${APPROVAL_TIMEOUT_MS / 60_000} 分鐘內沒有決定，${notDone}。` };
  if (outcome === "access_off") return { ok: false, error: "denied", message: `學生關閉了「允許 Agent 使用這台電腦」，${notDone}。` };
  if (outcome === "cancelled") return { ok: false, error: "denied", message: `這個呼叫已被取消，${notDone}。` };
  return { ok: false, error: "denied", message: `學生拒絕了，${notDone}。` };
}

/**
 * Why a Local Tool Approval still asks the student during Auto Approval (ADR 0014).
 * - secret_file: a `write_file` path or text, or a word in a `bash` command, is a Secret File.
 * - delete_outside: a `bash` `rm` anywhere in the command, with `-r` or `-f`, whose target starts with `/`, `~`, `$HOME`, `..` or a drive letter.
 */
export type AutoApprovalException = "secret_file" | "delete_outside";

export const AUTO_APPROVAL_EXCEPTION_LABELS: Record<AutoApprovalException, string> = {
  secret_file: "碰到機密檔案",
  delete_outside: "刪除專案資料夾以外的檔案",
};

// A target outside the Project Folder: absolute, the home folder, the parent folder, or a drive letter.
const OUTSIDE_TARGET = /^(\/|~|\$HOME\b|\$\{HOME\}|\.\.|[A-Za-z]:)/;

// The parts of a command that run on their own: split at `;`, `&&`, `||`, `|`, `&`, line ends, `( )`, `$(` and backquotes.
const COMMAND_BREAKS = /&&|\|\||\$\(|[;|&\n()`]/;
// `rm` as a command word, also with a path such as `/bin/rm`.
const isRm = (word: string) => word === "rm" || word.endsWith("/rm");

// An `rm` anywhere in the command, also inside `bash -c "..."`, `$( )` or after `xargs`, with -r/-f and a target outside.
function deletesOutside(command: string): boolean {
  for (const part of command.split(COMMAND_BREAKS)) {
    const words = part.replace(/["']/g, " ").trim().split(/\s+/);
    const at = words.findIndex(isRm);
    if (at < 0) continue;
    const rest = words.slice(at + 1);
    const forced = rest.some(word => word === "--recursive" || word === "--force" || /^-[^-]*[rRf]/.test(word));
    if (forced && rest.some(word => !word.startsWith("-") && OUTSIDE_TARGET.test(word))) return true;
  }
  return false;
}

/**
 * The Auto Approval Exception of a request, or undefined. The rules match text, so they catch only clear cases (ADR 0014).
 * The Secret File check is the one that `read_file` uses (secretFile.ts): a secret file name or a folder that is wholly secret, and for `write_file` also its full path and a private key in the text.
 */
export function autoApprovalException(request: ApprovalRequest): AutoApprovalException | undefined {
  if (request.tool === "write_file") {
    const secret = isSecretPath(request.target) || (request.absolute !== undefined && isSecretPath(request.absolute)) || (request.contents ?? []).some(hasPrivateKey);
    return secret ? "secret_file" : undefined;
  }
  if (request.tool !== "bash") return undefined;
  if (commandNamesSecretFile(request.target)) return "secret_file";
  return deletesOutside(request.target) ? "delete_outside" : undefined;
}

/** The default time limit, from when an approval is shown (ADR 0013). */
export const APPROVAL_TIMEOUT_MS = 120_000;

/** The approval that the student sees now. */
export type ShownApproval = {
  /** Pass it back to `decide`. */
  id: string;
  request: ApprovalRequest;
  /** Why it asks also during Auto Approval. Undefined when it is not an Auto Approval Exception. */
  exception?: AutoApprovalException;
  /** Milliseconds since 1970, from `Date.now()`. */
  shownAt: number;
  expiresAt: number;
  /** How many other approvals wait behind this one. */
  waiting: number;
};

export type ApprovalDecision = "approve" | "deny";

/** Auto Approval while it is on. `endsAt` (milliseconds since 1970) is missing when it lasts until Local Tool Access turns off. */
export type AutoApprovalState = { endsAt?: number };

/**
 * The real Approver: one queue for the Device. One approval is shown at a time; the time limit
 * starts when it is shown. Every place where the student can decide (the page, the Approval Popup)
 * reads `shown()` or `subscribe`, and calls `decide`. The first decision wins.
 * Auto Approval (ADR 0014) lives here too, so every place that decides sees it.
 */
export type ApprovalQueue = Approver & {
  shown(): ShownApproval | undefined;
  /** Decides the shown approval. False when `id` is not the shown approval (already decided, timed out, or cancelled). */
  decide(id: string, decision: ApprovalDecision): boolean;
  /** Ends the shown approval and every waiting one with "access_off", and ends Auto Approval. */
  denyAll(): void;
  /**
   * Starts Auto Approval for `durationMs`, or until Local Tool Access turns off when it is undefined.
   * Every waiting approval that is not an Auto Approval Exception settles "auto"; exceptions stay,
   * also the shown one. While it is on, a new request that is not an exception settles "auto" at once.
   */
  startAutoApproval(durationMs: number | undefined): void;
  /** Ends Auto Approval. Nothing happens when it is off. */
  stopAutoApproval(): void;
  /** Auto Approval now, or undefined when it is off. */
  autoApproval(): AutoApprovalState | undefined;
  /** Called with the shown approval (or undefined) each time it or Auto Approval changes. Returns the unsubscribe function. */
  subscribe(listener: (shown: ShownApproval | undefined) => void): () => void;
};

type Entry = { id: string; request: ApprovalRequest; exception?: AutoApprovalException; settle(outcome: ApprovalOutcome): void };

export function createApprovalQueue(options: { timeoutMs?: number } = {}): ApprovalQueue {
  const timeoutMs = options.timeoutMs ?? APPROVAL_TIMEOUT_MS;
  const entries: Entry[] = [];
  const listeners = new Set<(shown: ShownApproval | undefined) => void>();
  let shown: ShownApproval | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let auto: AutoApprovalState | undefined;
  let autoTimer: ReturnType<typeof setTimeout> | undefined;
  let nextId = 0;

  const snapshot = (): ShownApproval | undefined => shown && { ...shown, waiting: entries.length - 1 };

  const notify = () => {
    const current = snapshot();
    for (const listener of [...listeners]) {
      try { listener(current); } catch { /* one listener must not stop the others */ }
    }
  };

  /** Shows the first entry if nothing is shown, and tells the listeners when the shown approval changed. */
  const showNext = (changed: boolean) => {
    if (!shown && entries.length > 0) {
      const first = entries[0]!;
      const shownAt = Date.now();
      shown = { id: first.id, request: first.request, ...(first.exception ? { exception: first.exception } : {}), shownAt, expiresAt: shownAt + timeoutMs, waiting: 0 };
      timer = setTimeout(() => end(first.id, "timeout"), timeoutMs);
      changed = true;
    }
    if (changed) notify();
  };

  /** Ends one entry, shown or waiting. False when it has already ended. */
  const end = (id: string, outcome: ApprovalOutcome): boolean => {
    const index = entries.findIndex(entry => entry.id === id);
    if (index < 0) return false;
    const [entry] = entries.splice(index, 1);
    const wasShown = shown?.id === id;
    if (wasShown) {
      shown = undefined;
      if (timer) clearTimeout(timer);
      timer = undefined;
    }
    entry!.settle(outcome);
    showNext(wasShown);
    return true;
  };

  /** Ends Auto Approval. True when it was on. */
  const endAuto = (): boolean => {
    if (!auto) return false;
    auto = undefined;
    if (autoTimer) clearTimeout(autoTimer);
    autoTimer = undefined;
    return true;
  };

  return {
    request(request, signal) {
      if (signal?.aborted) return Promise.resolve("cancelled");
      const exception = autoApprovalException(request);
      if (auto && !exception) return Promise.resolve("auto");
      return new Promise<ApprovalOutcome>(resolve => {
        const id = `approval-${++nextId}`;
        const onAbort = () => end(id, "cancelled");
        signal?.addEventListener("abort", onAbort, { once: true });
        entries.push({
          id,
          request,
          ...(exception ? { exception } : {}),
          settle(outcome) { signal?.removeEventListener("abort", onAbort); resolve(outcome); },
        });
        // A new waiting approval changes the count that the shown one carries.
        showNext(shown !== undefined);
      });
    },
    shown: snapshot,
    decide(id, decision) {
      if (shown?.id !== id) return false;
      return end(id, decision === "approve" ? "approved" : "denied");
    },
    denyAll() {
      const changed = endAuto();
      for (const entry of [...entries].reverse()) end(entry.id, "access_off");
      if (changed) notify();
    },
    startAutoApproval(durationMs) {
      endAuto();
      auto = durationMs === undefined ? {} : { endsAt: Date.now() + durationMs };
      if (durationMs !== undefined) autoTimer = setTimeout(() => { if (endAuto()) notify(); }, durationMs);
      for (const entry of entries.filter(entry => !entry.exception)) end(entry.id, "auto");
      notify();
    },
    stopAutoApproval() {
      if (endAuto()) notify();
    },
    autoApproval: () => auto && { ...auto },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
