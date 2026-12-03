// Local Tool Approval (ADR 0013): a Local Tool that changes the computer waits for the student.
// Tools ask an Approver. The real Approver is the approval queue in this file; tests use a fake one.
import type { Refusal } from "./deviceConnection";
import { isSecretFileName } from "./projectPath";

/** The Local Tools that need a Local Tool Approval. */
export type ApprovalTool = "write_file" | "bash" | "save_image";

export type ApprovalRequest = {
  /** The Local Tool that asks. */
  tool: ApprovalTool;
  /** One line, for example "寫入新檔案 src/main.py". */
  title: string;
  /** The exact change in full: the content, the changed lines, or the command. */
  body: string;
  /** What the Auto Approval Exception rules check: the path in the Project Folder (`write_file`, `save_image`) or the command (`bash`). */
  target: string;
  /** The Project Folder the tool works in. */
  folder: string;
};

/**
 * How an approval ended. Only "approved" lets the tool continue.
 * "access_off": Local Tool Access was turned off. "cancelled": the relay cancelled the call.
 */
export type ApprovalOutcome = "approved" | "denied" | "timeout" | "access_off" | "cancelled";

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
  return outcome === "approved" ? undefined : approvalRefusal(outcome, notDone);
}

export function approvalRefusal(outcome: Exclude<ApprovalOutcome, "approved">, notDone: string): Refusal {
  if (outcome === "timeout") return { ok: false, error: "approval_timeout", message: `學生在 ${APPROVAL_TIMEOUT_MS / 60_000} 分鐘內沒有決定，${notDone}。` };
  if (outcome === "access_off") return { ok: false, error: "denied", message: `學生關閉了「允許 Agent 使用這台電腦」，${notDone}。` };
  if (outcome === "cancelled") return { ok: false, error: "denied", message: `這個呼叫已被取消，${notDone}。` };
  return { ok: false, error: "denied", message: `學生拒絕了，${notDone}。` };
}

/**
 * Why a Local Tool Approval still asks the student during Auto Approval (ADR 0014).
 * - secret_file: a `write_file` path, or a word in a `bash` command, is a Secret File.
 * - delete_outside: a `bash` `rm` with `-r` or `-f` whose target starts with `/`, `~`, `$HOME`, `..` or a drive letter.
 */
export type AutoApprovalException = "secret_file" | "delete_outside";

export const AUTO_APPROVAL_EXCEPTION_LABELS: Record<AutoApprovalException, string> = {
  secret_file: "碰到機密檔案",
  delete_outside: "刪除專案資料夾以外的檔案",
};

// The words of a command, split at spaces, quotes and shell punctuation.
const commandWords = (command: string) => command.split(/[\s'"`=<>|;&()]+/).filter(Boolean);
// A target outside the Project Folder: absolute, the home folder, the parent folder, or a drive letter.
const OUTSIDE_TARGET = /^(\/|~|\$HOME\b|\$\{HOME\}|\.\.|[A-Za-z]:)/;

function deletesOutside(command: string): boolean {
  for (const part of command.split(/&&|\|\||[;|\n]/)) {
    const words = part.trim().split(/\s+/).map(word => word.replace(/^["']|["']$/g, ""));
    if (words[0] === "sudo") words.shift();
    if (words[0] !== "rm") continue;
    const options = words.slice(1).filter(word => word.startsWith("-"));
    const forced = options.some(option => option === "--recursive" || option === "--force" || /^-[^-]*[rRf]/.test(option));
    if (forced && words.slice(1).some(word => !word.startsWith("-") && OUTSIDE_TARGET.test(word))) return true;
  }
  return false;
}

/**
 * The Auto Approval Exception of a request, or undefined. The rules match text, so they catch only clear cases (ADR 0014).
 * The Secret File check is the one that `read_file` uses.
 */
export function autoApprovalException(request: ApprovalRequest): AutoApprovalException | undefined {
  if (request.tool === "write_file") return isSecretFileName(request.target) ? "secret_file" : undefined;
  if (request.tool !== "bash") return undefined;
  if (commandWords(request.target).some(isSecretFileName)) return "secret_file";
  return deletesOutside(request.target) ? "delete_outside" : undefined;
}

/** The default time limit, from when an approval is shown (ADR 0013). */
export const APPROVAL_TIMEOUT_MS = 120_000;

/** The approval that the student sees now. */
export type ShownApproval = {
  /** Pass it back to `decide`. */
  id: string;
  request: ApprovalRequest;
  /** Milliseconds since 1970, from `Date.now()`. */
  shownAt: number;
  expiresAt: number;
  /** How many other approvals wait behind this one. */
  waiting: number;
};

export type ApprovalDecision = "approve" | "deny";

/**
 * The real Approver: one queue for the Device. One approval is shown at a time; the time limit
 * starts when it is shown. Every place where the student can decide (the page, the Approval Popup)
 * reads `shown()` or `subscribe`, and calls `decide`. The first decision wins.
 */
export type ApprovalQueue = Approver & {
  shown(): ShownApproval | undefined;
  /** Decides the shown approval. False when `id` is not the shown approval (already decided, timed out, or cancelled). */
  decide(id: string, decision: ApprovalDecision): boolean;
  /** Ends the shown approval and every waiting one with "access_off". */
  denyAll(): void;
  /** Called with the shown approval (or undefined) each time it changes. Returns the unsubscribe function. */
  subscribe(listener: (shown: ShownApproval | undefined) => void): () => void;
};

type Entry = { id: string; request: ApprovalRequest; settle(outcome: ApprovalOutcome): void };

export function createApprovalQueue(options: { timeoutMs?: number } = {}): ApprovalQueue {
  const timeoutMs = options.timeoutMs ?? APPROVAL_TIMEOUT_MS;
  const entries: Entry[] = [];
  const listeners = new Set<(shown: ShownApproval | undefined) => void>();
  let shown: ShownApproval | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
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
      shown = { id: first.id, request: first.request, shownAt, expiresAt: shownAt + timeoutMs, waiting: 0 };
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

  return {
    request(request, signal) {
      if (signal?.aborted) return Promise.resolve("cancelled");
      return new Promise<ApprovalOutcome>(resolve => {
        const id = `approval-${++nextId}`;
        const onAbort = () => end(id, "cancelled");
        signal?.addEventListener("abort", onAbort, { once: true });
        entries.push({
          id,
          request,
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
      for (const entry of [...entries].reverse()) end(entry.id, "access_off");
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
