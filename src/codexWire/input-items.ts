import { list, type JsonObject } from "../adapters/types";

// Codex-private input items, and the rules that both upstream paths use for them.
// Router takes only standard items (Router ADR 0105), so VansPod converts these first.

/** Stored summaries from an earlier compaction. Only the backend that made them can read them. */
export const COMPACTION_ITEM_TYPES: ReadonlySet<string> = new Set(["compaction", "compaction_summary", "context_compaction"]);
export const OPAQUE_COMPACTION_NOTE = "[earlier conversation was compacted; the summary is stored in a format this model cannot read]";

/** Items that would leave a tool call or result with no pair. They fail instead of being skipped. */
export const UNPAIRABLE_ITEM_TYPES: ReadonlySet<string> = new Set(["local_shell_call", "tool_search_call", "tool_search_output"]);

export const SUB_AGENT_MESSAGE_NOTE = "(sub-agent message received)";

/** A context_compaction with no payload is only a marker: its summary follows as its own user message. */
export function isCompactionMarker(item: JsonObject): boolean {
  return item.type === "context_compaction" && typeof item.encrypted_content !== "string";
}

/** The content parts of an agent_message, which Codex uses to send a task to a sub-agent
 * and to replay a sub-agent reply. A string becomes one input_text part. An
 * encrypted_content part, where Codex puts the task text, becomes input_text; one with
 * no string value is removed. Blank text parts are removed, because Anthropic refuses an
 * empty text block. With nothing left, the parts are the sub-agent note. */
export function agentMessageParts(content: unknown): unknown[] {
  const parts = typeof content === "string" ? [{ type: "input_text", text: content }] : content == null ? [] : list(content, "agent_message content");
  const kept = parts.map(encryptedContentAsText).filter(part => part !== undefined && !isBlankText(part));
  return kept.length ? kept : [{ type: "input_text", text: SUB_AGENT_MESSAGE_NOTE }];
}

function encryptedContentAsText(part: unknown): unknown {
  if (!part || typeof part !== "object" || (part as JsonObject).type !== "encrypted_content") return part;
  const value = (part as JsonObject).encrypted_content;
  return typeof value === "string" ? { type: "input_text", text: value } : undefined;
}

function isBlankText(part: unknown): boolean {
  if (!part || typeof part !== "object") return false;
  const record = part as JsonObject;
  return (record.type === "input_text" || record.type === "output_text") && !String(record.text ?? "").trim();
}
