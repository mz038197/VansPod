import { object, type JsonObject } from "../adapters/types";
import { normalizeCodexRequest } from "./request";
import { flattenToolNamespaces, restoreToolNamespaceEvent, type RestoreToolCall } from "./tool-namespaces";

/** Chat has flat tool names; keep an explicit mapping back to Codex namespaces. */
export function codexChatTools(raw: JsonObject): { body: JsonObject; restore: RestoreToolCall } {
  return flattenToolNamespaces(normalizeCodexRequest(raw));
}

export async function* restoreChatToolStream(source: AsyncGenerator<string>, restore: RestoreToolCall): AsyncGenerator<string> {
  for await (const chunk of source) yield chunk.replace(/^data: (.+)$/gm, (line, raw: string) => raw === "[DONE]" ? line : `data: ${JSON.stringify(restoreToolNamespaceEvent(object(JSON.parse(raw), "event"), restore))}`);
}
