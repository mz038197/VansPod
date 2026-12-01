// Local Tool Approval (ADR 0013): a Local Tool that changes the computer waits for the student.
// Tools ask an Approver. The real Approver is the approval queue in this file; tests use a fake one.
import type { Refusal } from "./deviceConnection";

/** What the student sees for one approval. Each tool fills it with its own display content. */
/** The Local Tools that need a Local Tool Approval. */
export type ApprovalTool = "write_file" | "bash" | "save_image";

export type ApprovalRequest = {
  /** The Local Tool that asks. */
  tool: ApprovalTool;
  /** One line, for example "寫入新檔案 src/main.py". */
  title: string;
  /** The exact change in full: the content, the changed lines, or the command. */
  body: string;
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
  if (outcome === "access_off") return { ok: false, error: "denied", message: `學生關閉了「讓 Agent Builder 使用這台電腦」，${notDone}。` };
  if (outcome === "cancelled") return { ok: false, error: "denied", message: `這個呼叫已被取消，${notDone}。` };
  return { ok: false, error: "denied", message: `學生拒絕了，${notDone}。` };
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
