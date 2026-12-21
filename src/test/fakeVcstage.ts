import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";

// A fake VCStage tool port (vcstage ADR 0006, VC-358): `/mcp` answers `tools/call` as JSON with no
// session, and `/check` answers a JSON object. Like the real one, it refuses a request that has an
// `Origin` or another `Host` with 403, and a wrong code with 401.
//
//   await withFakeVcstage(async vcstage => {
//     await vcstage.writeNote(folder);                       // the folder now "has" this VCStage
//     vcstage.answerTool = call => ({ ok: true, tools: [] });  // what list_my_tools or use_my_tool answers
//     vcstage.answerCheck = body => ({ ok: true });            // what /check answers
//     ... call the Local Tool, then look at vcstage.requests
//   });

export const FAKE_CODE = "fake-code-7f3a91";

export type FakeVcstageRequest = { method: string; path: string; headers: http.IncomingHttpHeaders; body: unknown };
export type ToolCall = { name: string; arguments: Record<string, unknown> };

export type FakeVcstage = {
  port: number;
  /** Every request so far, also a refused one. */
  requests: FakeVcstageRequest[];
  /** The code that this VCStage accepts. */
  code: string;
  /** The object that a tool answers. It may be a promise, for example one that never settles. */
  answerTool(call: ToolCall): unknown;
  /** The object that `/check` answers. */
  answerCheck(body: unknown): unknown;
  /** The object that `/stopped` answers. Undefined, as in a VCStage without `/stopped`: HTTP 404. */
  answerStopped: ((body: unknown) => unknown) | undefined;
  /** Set it to answer each accepted request with this status and text. */
  raw: { status: number; text: string; headers?: Record<string, string> } | undefined;
  /** Settles when the other side closes the connection of a request that has no answer yet. */
  disconnected: Promise<void>;
  /** Ends every open connection at once, as when VCStage stops during a request. */
  dropConnections(): void;
  /** Writes `.vcstage/connection.key` in `folder`, for this VCStage. `extra` adds or replaces fields. */
  writeNote(folder: string, extra?: Record<string, unknown>): Promise<void>;
};

/**
 * The HTTP body of a tool answer, as `mcp` 2.3.0 sends it. A tool that returns a plain `dict` has no
 * `structuredContent`, so the fake leaves it out.
 */
export function mcpAnswer(text: string, id: unknown = 1): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: false } });
}

/** Writes `text` as the connection note of `folder`. */
export async function writeNoteText(folder: string, text: string): Promise<void> {
  await fs.mkdir(path.join(folder, ".vcstage"), { recursive: true });
  await fs.writeFile(path.join(folder, ".vcstage", "connection.key"), text);
}

export async function withFakeVcstage(run: (vcstage: FakeVcstage) => Promise<void>): Promise<void> {
  let sawDisconnect!: () => void;
  const server = http.createServer(async (req, res) => {
    res.on("close", () => { if (!res.writableEnded) sawDisconnect(); });
    let text = "";
    for await (const chunk of req.setEncoding("utf8")) text += chunk;
    const body: unknown = text ? JSON.parse(text) : undefined;
    vcstage.requests.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body });
    const send = (status: number, answer: string, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(answer);
    };
    const host = (req.headers.host ?? "").replace(/:\d+$/, "");
    if (req.headers.origin !== undefined || !["127.0.0.1", "localhost"].includes(host)) return send(403, "{}");
    if (req.headers["x-vcstage-code"] !== vcstage.code) return send(401, "{}");
    if (vcstage.raw) return send(vcstage.raw.status, vcstage.raw.text, vcstage.raw.headers);
    if (req.method !== "POST") return send(405, "{}");
    if (req.url === "/check") return send(200, JSON.stringify(await vcstage.answerCheck(body)));
    if (req.url === "/stopped" && vcstage.answerStopped) return send(200, JSON.stringify(await vcstage.answerStopped(body)));
    const rpc = body as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: ToolCall };
    if (req.url !== "/mcp" || rpc.jsonrpc !== "2.0" || rpc.method !== "tools/call" || !rpc.params) return send(404, "{}");
    if (!req.headers.accept?.includes("application/json")) return send(406, "{}");
    const answer = await vcstage.answerTool(rpc.params);
    send(200, mcpAnswer(JSON.stringify(answer, null, 2), rpc.id));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const { port } = address;
  const vcstage: FakeVcstage = {
    port,
    requests: [],
    code: FAKE_CODE,
    answerTool: () => ({ ok: true, tools: [] }),
    answerCheck: () => ({ ok: true }),
    answerStopped: undefined,
    raw: undefined,
    disconnected: new Promise(resolve => { sawDisconnect = resolve; }),
    dropConnections: () => server.closeAllConnections(),
    writeNote: (folder, extra = {}) => writeNoteText(folder, JSON.stringify({ port, code: vcstage.code, ...extra })),
  };
  try { await run(vcstage); }
  finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
