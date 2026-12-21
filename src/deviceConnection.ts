// Device connection: while Local Tool Access is on, VansPod keeps one WebSocket to the
// vans-mcp-server relay and answers the Local Tool calls that come through it.
// Wire protocol: vans-mcp-server docs/device-relay-protocol.md. Design: docs/adr/0013.

export type LocalToolError =
  | "denied" | "approval_timeout" | "no_project_folder" | "outside_project_folder" | "secret_file"
  | "not_found" | "invalid_arguments" | "unknown_tool" | "vcstage_not_running" | "failed";

export type LocalToolReply = { ok: true; result: unknown } | { ok: false; error: LocalToolError; message: string };

/** A Local Tool reply that refuses or fails. */
export type Refusal = Extract<LocalToolReply, { ok: false }>;

/**
 * Answers one Local Tool call. `signal` aborts when the relay sends `cancel` or the connection ends.
 * `listRefresh` is the `list_refresh` mark of the relay: vans-mcp-server made this call by itself, not the Remote Agent (ADR 0019).
 */
export type LocalToolHandler = (tool: string, args: Record<string, unknown>, signal: AbortSignal, listRefresh: boolean) => Promise<LocalToolReply>;

export type DeviceState = "off" | "connecting" | "connected" | "retrying";

export type DeviceStatus = {
  /** Local Tool Access. */
  on: boolean;
  state: DeviceState;
  /** The computer name sent in `hello`. */
  device: string;
  /** Why the Device stopped or waits, for the student. */
  message?: string;
  /** While `retrying`: the wait before the next attempt. */
  retryInMs?: number;
};

export type DeviceConnection = {
  /** Turns Local Tool Access on and connects with this Classroom API Key. */
  start(apiKey: string): void;
  /** Turns Local Tool Access off and disconnects. */
  stop(): void;
  status(): DeviceStatus;
  /** Calls `listener` with each new status, also when the relay turns Local Tool Access off by itself. Returns the unsubscribe function. */
  subscribe(listener: (status: DeviceStatus) => void): () => void;
};

export type DeviceConnectionOptions = {
  url: string;
  device: string;
  handle: LocalToolHandler;
  retry?: { firstMs: number; maxMs: number };
  onChange?(status: DeviceStatus): void;
};

const MAX_DEVICE_NAME = 64;
const REFUSED = 4401;
const BAD_HELLO = 4400;
const REPLACED = 4409;

/** The computer name as the relay accepts it: trimmed, at most 64 characters, never empty. */
export function deviceName(hostname: string): string {
  return hostname.trim().slice(0, MAX_DEVICE_NAME).trim() || "VansPod";
}

export function createDeviceConnection(options: DeviceConnectionOptions): DeviceConnection {
  const retry = options.retry ?? { firstMs: 1_000, maxMs: 30_000 };
  const device = deviceName(options.device);
  let current: DeviceStatus = { on: false, state: "off", device };
  let apiKey: string | undefined;
  let socket: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextDelay = retry.firstMs;
  // Each attempt has its own number; events from an older socket are ignored.
  let attempt = 0;
  const calls = new Map<string, AbortController>();
  const listeners = new Set<(status: DeviceStatus) => void>();

  const set = (next: Omit<DeviceStatus, "device">) => {
    current = { ...next, device };
    options.onChange?.({ ...current });
    for (const listener of [...listeners]) {
      try { listener({ ...current }); } catch { /* one listener must not stop the others */ }
    }
  };

  const abortCalls = () => {
    for (const control of calls.values()) control.abort();
    calls.clear();
  };

  const close = () => {
    attempt += 1;
    if (timer) clearTimeout(timer);
    timer = undefined;
    abortCalls();
    const open = socket;
    socket = undefined;
    if (open && open.readyState !== WebSocket.CLOSED && open.readyState !== WebSocket.CLOSING) open.close(1000);
  };

  const off = (message?: string) => {
    close();
    apiKey = undefined;
    set(message ? { on: false, state: "off", message } : { on: false, state: "off" });
  };

  const scheduleRetry = (message?: string) => {
    close();
    const wait = nextDelay;
    nextDelay = Math.min(nextDelay * 2, retry.maxMs);
    set({ on: true, state: "retrying", retryInMs: wait, ...(message ? { message } : {}) });
    timer = setTimeout(connect, wait);
  };

  const reply = (open: WebSocket, frame: object) => {
    if (open === socket && open.readyState === WebSocket.OPEN) open.send(JSON.stringify(frame));
  };

  const run = async (open: WebSocket, id: string, tool: string, args: Record<string, unknown>, listRefresh: boolean) => {
    const control = new AbortController();
    calls.set(id, control);
    let answer: LocalToolReply;
    try { answer = await options.handle(tool, args, control.signal, listRefresh); }
    catch (error) { answer = { ok: false, error: "failed", message: `本機工具失敗：${error instanceof Error ? error.message : "原因不明"}。` }; }
    if (calls.get(id) !== control || control.signal.aborted) return;
    calls.delete(id);
    reply(open, { type: "result", id, ...answer });
  };

  const connect = () => {
    timer = undefined;
    if (!apiKey) return;
    const mine = ++attempt;
    const key = apiKey;
    set({ on: true, state: "connecting" });
    let open: WebSocket;
    try { open = new WebSocket(options.url); }
    catch { scheduleRetry(); return; }
    socket = open;
    let refusal: string | undefined;
    open.addEventListener("open", () => {
      if (mine !== attempt) return;
      open.send(JSON.stringify({ type: "hello", api_key: key, device }));
    });
    open.addEventListener("message", event => {
      if (mine !== attempt || typeof event.data !== "string") return;
      let frame: Record<string, unknown>;
      try { frame = JSON.parse(event.data) as Record<string, unknown>; }
      catch { return; }
      if (!frame || typeof frame !== "object") return;
      if (frame.type === "welcome") { nextDelay = retry.firstMs; set({ on: true, state: "connected" }); return; }
      if (frame.type === "refused") { refusal = typeof frame.message === "string" ? frame.message : undefined; return; }
      if (frame.type === "cancel" && typeof frame.id === "string") {
        calls.get(frame.id)?.abort();
        calls.delete(frame.id);
        return;
      }
      if (frame.type === "call" && typeof frame.id === "string") {
        const id = frame.id;
        if (typeof frame.tool !== "string") { reply(open, { type: "result", id, ok: false, error: "invalid_arguments", message: "工具名稱不正確。" }); return; }
        const args = frame.arguments && typeof frame.arguments === "object" && !Array.isArray(frame.arguments) ? frame.arguments as Record<string, unknown> : {};
        void run(open, id, frame.tool, args, frame.list_refresh === true);
      }
    });
    open.addEventListener("close", event => {
      if (mine !== attempt) return;
      if (event.code === REFUSED) { off(refusal ?? "課堂連線被拒絕，已關閉「允許 Agent 使用這台電腦」。"); return; }
      if (event.code === BAD_HELLO) { off("VansPod 無法連上遠端 Agent 的轉送站（連線資料不正確），請更新 VansPod。"); return; }
      if (event.code === REPLACED) { off("這台電腦有另一個較新的連線，這個連線已停止。"); return; }
      scheduleRetry(refusal);
    });
  };

  return {
    start(key) {
      if (apiKey === key && current.on) return;
      close();
      apiKey = key;
      nextDelay = retry.firstMs;
      connect();
    },
    stop() { off(); },
    status() { return { ...current }; },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
