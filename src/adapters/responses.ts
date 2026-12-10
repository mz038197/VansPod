import type { AdapterRequest, ModelApiAdapter } from "./types";
import { claudeToResponses } from "./claude-request";
import { thinkingMode, upstreamRequestWithReplay } from "./claude-reasoning";
import { responsesToClaude } from "./claude-response";
import { responsesToMessagesStream } from "./responses-stream";
import { nativeStream, streamResponse } from "./stream";
import { jsonResponse, upstreamRequest } from "./transport";
import { codexResponsesUpstreamBody, normalizeCodexRequest } from "../codexWire/request";
import { CodexResponsesTools } from "../codexWire/responses-tools";
import { flattenToolNamespaces, restoreToolNamespaceEvent, restoreToolNamespaces } from "../codexWire/tool-namespaces";

export class ResponsesAdapter implements ModelApiAdapter {
  readonly id = "responses";
  async send(request: AdapterRequest): Promise<Response> {
    const normalized = request.client === "codex" ? normalizeCodexRequest(request.body) : undefined;
    const tools = normalized ? new CodexResponsesTools(normalized) : undefined;
    // Router takes only flat function tools, so Codex namespaces are flattened here and restored on the reply.
    const flatTools = normalized ? flattenToolNamespaces(codexResponsesUpstreamBody(normalized)) : undefined;
    const body = flatTools ? { ...flatTools.body, model: request.model } : claudeToResponses(request.body, request.model);
    const { response, abort } = await (normalized ? upstreamRequest : upstreamRequestWithReplay)(request, "/v1/responses", body);
    if (!response.ok) return response;
    if (flatTools && tools) {
      // With nothing to restore, the Router's reply goes to Codex byte for byte.
      const needsRestore = flatTools.flattened || tools.hasCustomTools;
      if (request.body.stream === true) return streamResponse(nativeStream(response, "responses", needsRestore ? data => tools.events(restoreToolNamespaceEvent(data, flatTools.restore)) : undefined), abort);
      return needsRestore ? jsonResponse(response, body => tools.response(restoreToolNamespaces(body, flatTools.restore))) : response;
    }
    if (request.body.stream === true) return streamResponse(responsesToMessagesStream(response, request.model, thinkingMode(request.body)), abort);
    return jsonResponse(response, body => responsesToClaude(body, request.model, thinkingMode(request.body)));
  }
}
