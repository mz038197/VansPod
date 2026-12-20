// The Local Tools for 「我的工具」 (ADR 0019). VCStage holds and runs the student's tools; VansPod
// only passes the call on and gives the answer of VCStage back unchanged.
import type { LocalToolReply, Refusal } from "./deviceConnection";
import { askApproval } from "./localToolApproval";
import type { ToolContext } from "./localTools";
import { callVcstageTool, checkVcstageTool, vcstageNotRunning, type VcstageAnswer } from "./vcstageConnection";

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

/**
 * `use_my_tool`: VCStage checks the call, the student decides, then VCStage runs the tool. A call that
 * would fail does not disturb the student. VCStage also judges a call with no `tool_name` or bad `values`.
 */
export async function useMyTool(projectFolder: string, args: Record<string, unknown>, signal: AbortSignal, context: ToolContext): Promise<LocalToolReply> {
  const call = { tool_name: args.tool_name, values: args.values };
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
  context.call.usedMyTool(name, inputs.join("\n"));
  const title = `使用工具：${name}`;
  const refusal = await askApproval(context.approver, {
    tool: "use_my_tool", title, body: [title, ...inputs].join("，"), target: name, folder: projectFolder,
  }, signal, "沒有使用工具");
  if (refusal) return refusal;
  const reply = await callVcstageTool(projectFolder, "use_my_tool", call, { timeoutMs: context.vcstageRunTimeoutMs, signal });
  if (reply.kind === "answer") return { ok: true, result: reply.answer };
  if (reply.kind === "cancelled") return { ...CANCELLED, message: `${CANCELLED.message}工具可能已經做了一部分。` };
  if (reply.kind === "timeout") {
    return {
      ok: false, error: "failed",
      message: `等了 ${context.vcstageRunTimeoutMs / 1000} 秒，VCStage 還沒有回答。工具可能已經做了一部分，不可以自己再試一次。請先告訴使用者，請他看看結果。`,
    };
  }
  return vcstageNotRunning();
}
