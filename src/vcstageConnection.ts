// The connection to the VCStage of the Project Folder (ADR 0019). VCStage writes its port and a
// secret code to `.vcstage/connection.key`. The note is read again for each request, because each
// start of VCStage makes a new one. The code goes only into the request header: no result or error
// of this file holds it.
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Refusal } from "./deviceConnection";

// Fixed, and never read from the note: only this computer can answer.
const VCSTAGE_HOST = "127.0.0.1";

/** What VCStage answers: always an object that says if it worked. */
export type VcstageAnswer = Record<string, unknown> & { ok: boolean };

/**
 * - answer: VCStage answered, also when its `ok` is false.
 * - unavailable: VCStage surely did not start the call: no good note, no connection, or HTTP 401.
 * - no_full_answer: the request reached VCStage, but then the connection was lost, or the answer was
 *   another HTTP status or not the expected JSON. VCStage may have done the call.
 * - timeout: the request had no full answer in time. cancelled: the relay cancelled the call.
 */
export type VcstageReply = { kind: "answer"; answer: VcstageAnswer } | { kind: "unavailable" | "no_full_answer" | "timeout" | "cancelled" };

export type VcstageWait = { timeoutMs: number; signal: AbortSignal };

/** The longest wait for an answer that runs no tool of the student. */
export const VCSTAGE_ANSWER_TIMEOUT_MS = 10_000;
/** The longest wait for a tool of the student to run. VCStage itself stops a tool after 30 seconds. */
export const VCSTAGE_RUN_TIMEOUT_MS = 40_000;
/** The time between two questions to VCStage about a stopped call. */
const STOP_CHECK_INTERVAL_MS = 500;

type Note = { port: number; code: string };

async function readNote(projectFolder: string): Promise<Note | undefined> {
  try {
    const note = JSON.parse(await fs.readFile(path.join(projectFolder, ".vcstage", "connection.key"), "utf8")) as Partial<Note> | null;
    const { port, code } = note ?? {};
    if (!Number.isInteger(port) || port! < 1 || port! > 65_535 || typeof code !== "string" || !code) return undefined;
    return { port: port!, code };
  } catch { return undefined; }
}

/** The connection worked, but VCStage refused the code, so it did nothing with the request. */
const REFUSED_STATUS = 401;

/**
 * Sends one POST and gives the text of an HTTP 200 answer. `mayRun` is called with true when the
 * connection is there, and with false when VCStage refused the code.
 * `node:http` adds no `Origin`, uses no proxy, and follows no redirect.
 */
function post(note: Note, route: string, body: unknown, signal: AbortSignal, mayRun: (may: boolean) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const request = http.request({
      host: VCSTAGE_HOST, port: note.port, path: route, method: "POST", agent: false, signal,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
        Accept: "application/json, text/event-stream",
        "X-VCStage-Code": note.code,
      },
    }, response => {
      if (response.statusCode === REFUSED_STATUS) mayRun(false);
      if (response.statusCode !== 200) { response.destroy(); reject(new Error(`HTTP ${response.statusCode}`)); return; }
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => { text += chunk; });
      response.on("end", () => resolve(text));
      response.on("error", reject);
    });
    request.on("socket", socket => socket.once("connect", () => mayRun(true)));
    request.on("error", reject);
    request.end(payload);
  });
}

async function ask(projectFolder: string, route: string, body: unknown, wait: VcstageWait, read: (text: string) => unknown): Promise<VcstageReply> {
  const timeout = AbortSignal.timeout(wait.timeoutMs);
  let mayHaveRun = false;
  try {
    const note = await readNote(projectFolder);
    if (!note) return { kind: "unavailable" };
    const answer = read(await post(note, route, body, AbortSignal.any([wait.signal, timeout]), may => { mayHaveRun = may; }));
    return typeof (answer as VcstageAnswer | null)?.ok === "boolean" ? { kind: "answer", answer: answer as VcstageAnswer } : { kind: "no_full_answer" };
  } catch {
    return { kind: wait.signal.aborted ? "cancelled" : timeout.aborted ? "timeout" : mayHaveRun ? "no_full_answer" : "unavailable" };
  }
}

/**
 * Calls one of the two shared tools of VCStage. Its MCP entry needs no session and answers plain JSON.
 * `callId` is the `call_id` of the passed check. VCStage then refuses a call that the student stopped.
 */
export function callVcstageTool(projectFolder: string, name: string, args: Record<string, unknown>, wait: VcstageWait, callId?: string): Promise<VcstageReply> {
  const params = { name, arguments: args, ...(callId === undefined ? {} : { _meta: { "vcstage/call_id": callId } }) };
  const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params };
  // MCP puts the object that the tool returns into the first content item, as JSON text.
  return ask(projectFolder, "/mcp", body, wait, text =>
    JSON.parse((JSON.parse(text) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text));
}

/** Asks VCStage to check a `use_my_tool` call. It runs no tool. */
export function checkVcstageTool(projectFolder: string, args: Record<string, unknown>, wait: VcstageWait): Promise<VcstageReply> {
  return ask(projectFolder, "/check", args, wait, JSON.parse);
}

/**
 * Asks VCStage again and again if the student stopped this call there, until `wait.signal` aborts.
 * True: VCStage said so. False: `wait.signal` aborted first. Any other answer, or none, is not a stop.
 */
export async function waitForVcstageStop(projectFolder: string, callId: string, wait: VcstageWait): Promise<boolean> {
  while (!wait.signal.aborted) {
    try { await sleep(STOP_CHECK_INTERVAL_MS, undefined, { signal: wait.signal }); } catch { return false; }
    const reply = await ask(projectFolder, "/stopped", { call_id: callId }, wait, JSON.parse);
    if (reply.kind === "answer" && reply.answer.ok && reply.answer.stopped === true) return true;
  }
  return false;
}

export function vcstageNotRunning(): Refusal {
  return {
    ok: false,
    error: "vcstage_not_running",
    message: "連不到這個資料夾的 VCStage 工具。請確認 VansPod 選的是 VCStage 資料夾，再重新執行 `uv run app`。還是不行時，請看終端機的訊息。",
  };
}
