import { codexToolGuidance, appendToolInstructions, codeModeInputDescription, CODE_MODE_RESULT_ECHO_SENTENCE, CODE_MODE_HOST_CONTRACT_SENTENCE } from "./tool-guidance";
import { AdapterError, allowedFields, list, object, string, type JsonObject } from "../adapters/types";
import { agentMessageParts, COMPACTION_ITEM_TYPES, isCompactionMarker, OPAQUE_COMPACTION_NOTE, UNPAIRABLE_ITEM_TYPES } from "./input-items";

/** Move Codex's inline tool catalog into the standard Responses tools field,
 * and drop configuration_update: the top-level reasoning field already holds its effort. */
export function normalizeCodexRequest(body: JsonObject): JsonObject {
  if (!Array.isArray(body.input)) return body;
  const tools = body.tools === undefined ? [] : [...list(body.tools, "tools")];
  const input: unknown[] = [];
  let dropped = false;
  let promoted = false;
  for (const item of body.input) {
    if (item && typeof item === "object" && (item as JsonObject).type === "configuration_update") {
      dropped = true;
      continue;
    }
    if (!item || typeof item !== "object" || (item as JsonObject).type !== "additional_tools") {
      input.push(item);
      continue;
    }
    const group = object(item, "additional_tools");
    allowedFields(group, ["type", "id", "role", "tools"], "additional_tools");
    tools.push(...list(group.tools, "additional_tools.tools"));
    promoted = true;
  }
  if (promoted) return { ...body, input, tools };
  return dropped ? { ...body, input } : body;
}

/** Router takes only the standard Responses format (Router ADR 0105). Lower freeform
 * tools consistently across declarations, selectors, calls and paired results, and
 * change the Codex-private input items into standard items (see standardInputItems). */
export function codexResponsesUpstreamBody(body: JsonObject): JsonObject {
  // This Codex private account selector is not part of the Router's Responses
  // contract. Other unknown fields remain intact for upstream extensions.
  const { access_programs: _accessPrograms, ...publicBody } = body;
  const guidance = codexToolGuidance(body);
  const tool = (value: unknown, namespace?: string): JsonObject => {
    const record = object(value, "tool");
    if (record.type === "namespace") return { ...record, tools: list(record.tools, "namespace tools").map(value => tool(value, String(record.name))) };
    if (record.type !== "custom") return record;
    const { format, ...rest } = record;
    const codeMode = guidance.codeMode && record.name === "exec" && (namespace === undefined || namespace === "functions");
    const description = `Raw input for ${String(record.name)}.${format === undefined ? "" : ` The input must follow this format definition: ${JSON.stringify(format)}`}`;
    return { ...rest, type: "function", parameters: { type: "object", properties: { input: {
      type: "string", description: codeMode ? codeModeInputDescription(description) : description,
    } }, required: ["input"], additionalProperties: false } };
  };
  const choice = (value: unknown): unknown => {
    if (!value || typeof value !== "object") return value;
    const record = object(value, "tool_choice");
    if (record.type === "custom") return { ...record, type: "function" };
    if (record.type === "allowed_tools") return { ...record, tools: list(record.tools, "allowed tools").map(choice) };
    return record;
  };
  return { ...publicBody,
    ...(guidance.codeMode ? { instructions: appendToolInstructions(typeof body.instructions === "string" ? body.instructions : "", [CODE_MODE_RESULT_ECHO_SENTENCE, CODE_MODE_HOST_CONTRACT_SENTENCE]) } : {}),
    ...(body.tools === undefined ? {} : { tools: list(body.tools, "tools").map(value => tool(value)) }),
    ...(body.tool_choice === undefined ? {} : { tool_choice: choice(body.tool_choice) }),
    ...(Array.isArray(body.input) ? { input: body.input.flatMap(value => standardInputItems(object(value, "input item"))) } : {}),
  };
}

const STANDARD_ITEM_TYPES: ReadonlySet<string> = new Set(["message", "function_call", "function_call_output", "reasoning"]);

/** One Codex input item as the standard items Router takes, with the same rules as the Chat path:
 * - a freeform tool call or result becomes a function call or result;
 * - an agent_message (a sub-agent reply) becomes a user message;
 * - a stored compaction summary becomes a user note, and a bare compaction marker is skipped;
 * - an item that would leave an unpaired tool call fails;
 * - any other private or future item type (such as web_search_call) is skipped. */
function standardInputItems(item: JsonObject): JsonObject[] {
  if (item.type === "custom_tool_call") {
    const { input, id: _id, ...rest } = item;
    return [{ ...rest, type: "function_call", arguments: JSON.stringify({ input: string(input, "custom tool input") }) }];
  }
  if (item.type === "custom_tool_call_output") {
    const { id: _id, ...rest } = item;
    return [{ ...rest, type: "function_call_output" }];
  }
  if (item.type === "agent_message") return [userMessage(agentMessageParts(item.content))];
  if (COMPACTION_ITEM_TYPES.has(String(item.type))) return isCompactionMarker(item) ? [] : [userMessage([{ type: "input_text", text: OPAQUE_COMPACTION_NOTE }])];
  // A typeless item with a role is a message, as on the Chat path.
  if (item.type === undefined ? typeof item.role === "string" : STANDARD_ITEM_TYPES.has(String(item.type))) return [item];
  if (item.type === undefined || UNPAIRABLE_ITEM_TYPES.has(String(item.type))) throw new AdapterError(`無法轉換輸入類型 ${String(item.type)}。`);
  return [];
}

function userMessage(content: unknown[]): JsonObject {
  return { type: "message", role: "user", content };
}
