// The Local Tools for 「我的工具」 (ADR 0019). VCStage holds and runs the student's tools; VansPod
// only passes the call on and gives the answer of VCStage back unchanged.
import type { LocalToolReply, Refusal } from "./deviceConnection";
import { askApproval, type ApprovalRequest } from "./localToolApproval";
import type { ToolContext } from "./localTools";
import { resultHasPrivateKey } from "./secretFile";
import { callVcstageTool, checkVcstageTool, vcstageNotRunning, waitForVcstageStop, type VcstageAnswer } from "./vcstageConnection";

const CANCELLED: Refusal = { ok: false, error: "failed", message: "這個呼叫已被取消。" };

/** How the student sees a My Tool: 「登記點心（order_snack）」, or only the English name when it has no Chinese one. */
export function myToolName(title: string, toolName: string): string {
  return title === toolName ? toolName : `${title}（${toolName}）`;
}

/** `list_my_tools` only reads the list, so it needs no Local Tool Approval. */
export async function listMyTools(projectFolder: string, _args: Record<string, unknown>, signal: AbortSignal, context: ToolContext): Promise<LocalToolReply> {
  const reply = await callVcstageTool(projectFolder, "list_my_tools", {}, { timeoutMs: context.vcstageAnswerTimeoutMs, signal });
  if (reply.kind === "answer") return { ok: true, result: reply.answer };
  if (reply.kind === "cancelled") return CANCELLED;
  return vcstageNotRunning();
}

/** The run may have done something, so the Agent must not call the tool again by itself. */
function mayHaveRun(reason: string): Refusal {
  return { ok: false, error: "failed", message: `${reason}工具可能已經做了一部分，不可以自己再試一次。請先告訴使用者，請他看看結果。` };
}

type CheckedValue = { label: string; value: unknown };

/** The Chinese and English name in an answer of VCStage, or undefined when it does not know the tool. */
function checkedName(answer: VcstageAnswer): string | undefined {
  return typeof answer.title === "string" && typeof answer.tool_name === "string" ? myToolName(answer.title, answer.tool_name) : undefined;
}

/** The values in a passed check, or undefined when they are not what VansPod expects. */
function checkedValues(answer: VcstageAnswer): CheckedValue[] | undefined {
  const values = answer.values;
  return Array.isArray(values) && values.every(item => typeof item?.label === "string" && "value" in item) ? values : undefined;
}

function valueText(value: unknown): string {
  if (typeof value === "boolean") return value ? "是" : "否";
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** The values as the Agent sent them, for the Remote Agent Log: one line for each name, or the whole thing when it is not an object. */
function sentValues(values: unknown): string {
  if (values === undefined) return "";
  if (typeof values !== "object" || values === null || Array.isArray(values)) return valueText(values);
  return Object.entries(values).map(([name, value]) => `${name}：${valueText(value)}`).join("\n");
}

/** Asks the student. The approval ends as cancelled when the student stops the call in VCStage (停止). */
async function askUntilStopped(projectFolder: string, callId: string | undefined, request: ApprovalRequest, signal: AbortSignal, context: ToolContext): Promise<Refusal | undefined> {
  const stopped = new AbortController();
  const decided = new AbortController();
  // A VCStage that gives no call_id cannot say that a call is stopped.
  if (callId !== undefined) {
    void waitForVcstageStop(projectFolder, callId, { timeoutMs: context.vcstageAnswerTimeoutMs, signal: AbortSignal.any([signal, decided.signal]) })
      .then(isStopped => { if (isStopped) stopped.abort(); });
  }
  try { return await askApproval(context.approver, request, AbortSignal.any([signal, stopped.signal]), "沒有使用工具"); }
  finally { decided.abort(); }
}

/**
 * `use_my_tool`: VCStage checks the call, the student decides, then VCStage runs the tool. A call that
 * would fail does not disturb the student. VCStage also judges a call with no `tool_name` or bad `values`.
 */
export async function useMyTool(projectFolder: string, args: Record<string, unknown>, signal: AbortSignal, context: ToolContext): Promise<LocalToolReply> {
  const call = { tool_name: args.tool_name, values: args.values };
  context.call.filledIn(sentValues(args.values));
  const check = await checkVcstageTool(projectFolder, call, { timeoutMs: context.vcstageAnswerTimeoutMs, signal });
  if (check.kind === "cancelled") return CANCELLED;
  if (check.kind !== "answer") return vcstageNotRunning();
  const name = checkedName(check.answer);
  if (!check.answer.ok) {
    if (name) context.call.target(name);
    return { ok: true, result: check.answer };
  }
  const values = checkedValues(check.answer);
  if (!name || !values) return vcstageNotRunning();
  const inputs = values.map(({ label, value }) => `${label}：${valueText(value)}`);
  context.call.target(name);
  context.call.filledIn(inputs.join("\n"));
  const title = `使用工具：${name}`;
  const callId = typeof check.answer.call_id === "string" ? check.answer.call_id : undefined;
  const refusal = await askUntilStopped(projectFolder, callId, {
    tool: "use_my_tool", title, body: [title, ...inputs].join("，"), target: name, folder: projectFolder,
  }, signal, context);
  if (refusal) return refusal;
  const reply = await callVcstageTool(projectFolder, "use_my_tool", call, { timeoutMs: context.vcstageRunTimeoutMs, signal }, callId);
  if (reply.kind === "answer") {
    // The Agent receives the result, but the Remote Agent Log does not keep a private key.
    if (resultHasPrivateKey(reply.answer)) context.call.touchesSecretFile();
    return { ok: true, result: reply.answer };
  }
  if (reply.kind === "cancelled") return { ...CANCELLED, message: `${CANCELLED.message}工具可能已經做了一部分。` };
  if (reply.kind === "timeout") return mayHaveRun(`等了 ${context.vcstageRunTimeoutMs / 1000} 秒，VCStage 還沒有回答。`);
  if (reply.kind === "no_full_answer") return mayHaveRun("沒有收到 VCStage 的完整回答。");
  return vcstageNotRunning();
}
