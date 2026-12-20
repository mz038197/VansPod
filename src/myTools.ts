// The Local Tools for 「我的工具」 (ADR 0019). VCStage holds and runs the student's tools; VansPod
// only passes the call on and gives the answer of VCStage back unchanged.
import type { LocalToolReply } from "./deviceConnection";
import type { ToolContext } from "./localTools";
import { callVcstageTool, vcstageNotRunning } from "./vcstageConnection";

/** `list_my_tools` only reads the list, so it needs no Local Tool Approval. */
export async function listMyTools(projectFolder: string, _args: Record<string, unknown>, signal: AbortSignal, context: ToolContext): Promise<LocalToolReply> {
  const reply = await callVcstageTool(projectFolder, "list_my_tools", {}, { timeoutMs: context.vcstageAnswerTimeoutMs, signal });
  if (reply.kind === "answer") return { ok: true, result: reply.answer };
  if (reply.kind === "cancelled") return { ok: false, error: "failed", message: "這個呼叫已被取消。" };
  return vcstageNotRunning();
}
