import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import type { Duplex } from "node:stream";
import { once } from "node:events";

// A fake vans-mcp-server Device relay. It speaks the wire protocol in
// vans-mcp-server docs/device-relay-protocol.md over a small WebSocket server
// written here, so the tests need no WebSocket package and no real network.
//
//   await withFakeRelay(async relay => {
//     device.start(KEY);                          // the code under test connects to relay.url
//     const link = await relay.nextConnection();
//     assert.deepEqual(await link.accept(), { type: "hello", api_key: KEY, device: "PC" });
//     const reply = await link.call("local_status");  // the Device's "result" frame
//   });

export type RelayFrame = Record<string, unknown> & { type?: unknown };

export class RelayConnection {
  private readonly frames: RelayFrame[] = [];
  private readonly waiters: Array<(frame: RelayFrame) => void> = [];
  // `call` waits here by id, so several calls can wait at the same time.
  private readonly results = new Map<string, (frame: RelayFrame) => void>();
  private nextCallId = 0;
  /** Settles with the close code the Device sent, or 1006 when the socket ended without one. */
  readonly closed: Promise<number>;
  private closeSeen!: (code: number) => void;
  private ended = false;

  constructor(private readonly socket: Duplex) {
    this.closed = new Promise(resolve => { this.closeSeen = resolve; });
    socket.on("close", () => this.finish(1006));
    socket.on("error", () => this.finish(1006));
  }

  /** The next JSON text frame from the Device. Fails after `ms` milliseconds. */
  next(ms = 2_000): Promise<RelayFrame> {
    const ready = this.frames.shift();
    if (ready) return Promise.resolve(ready);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(take);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error("fake relay: the Device sent no frame in time"));
      }, ms);
      const take = (frame: RelayFrame) => { clearTimeout(timer); resolve(frame); };
      this.waiters.push(take);
    });
  }

  send(frame: unknown): void { this.write(0x1, Buffer.from(JSON.stringify(frame))); }
  sendText(text: string): void { this.write(0x1, Buffer.from(text)); }

  /** Closes like the server: a close frame with `code`, then the socket ends. */
  close(code: number, reason = ""): void {
    if (this.ended) return;
    const body = Buffer.alloc(2 + Buffer.byteLength(reason));
    body.writeUInt16BE(code, 0); body.write(reason, 2);
    this.write(0x8, body);
    this.socket.end();
  }

  /** Drops the socket with no close frame, like a network drop. */
  drop(): void { this.socket.destroy(); }

  /** Reads `hello`, answers `welcome`, and returns the `hello` frame. */
  async accept(): Promise<RelayFrame> {
    const hello = await this.next();
    this.send({ type: "welcome", device: hello.device });
    return hello;
  }

  /** Reads `hello`, answers `refused`, closes with `code`, and returns the `hello` frame. */
  async refuse(reason: string, message: string, code = 4401): Promise<RelayFrame> {
    const hello = await this.next();
    this.send({ type: "refused", reason, message });
    this.close(code, reason);
    return hello;
  }

  /** Sends a `call` and waits for the `result` frame with the same id. Several calls can wait at once. */
  call(tool: string, args: Record<string, unknown> = {}, id = `call-${++this.nextCallId}`, ms = 10_000): Promise<RelayFrame> {
    const index = this.frames.findIndex(frame => frame.type === "result" && frame.id === id);
    const result = index >= 0 ? Promise.resolve(this.frames.splice(index, 1)[0]!) : new Promise<RelayFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.results.delete(id);
        reject(new Error(`fake relay: no result for ${id} in time`));
      }, ms);
      this.results.set(id, frame => { clearTimeout(timer); resolve(frame); });
    });
    this.send({ type: "call", id, tool, arguments: args });
    return result;
  }

  cancel(id: string): void { this.send({ type: "cancel", id }); }

  received(frame: Buffer): void {
    let parsed: RelayFrame;
    try { parsed = JSON.parse(frame.toString("utf8")) as RelayFrame; }
    catch { parsed = { type: "not-json", text: frame.toString("utf8") }; }
    const result = parsed.type === "result" && typeof parsed.id === "string" ? this.results.get(parsed.id) : undefined;
    if (result) { this.results.delete(parsed.id as string); result(parsed); return; }
    const waiter = this.waiters.shift();
    if (waiter) waiter(parsed); else this.frames.push(parsed);
  }

  finish(code: number): void {
    if (this.ended) return;
    this.ended = true;
    this.closeSeen(code);
  }

  write(opcode: number, payload: Buffer): void {
    if (this.ended || this.socket.destroyed) return;
    const length = payload.length;
    const head = length < 126 ? Buffer.from([0x80 | opcode, length])
      : length < 65_536 ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff])
      : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(length)); return b; })()]);
    this.socket.write(Buffer.concat([head, payload]));
  }
}

export type FakeRelay = {
  /** The Device URL, for example `ws://127.0.0.1:1234/device`. */
  url: string;
  /** The next Device that connects. Fails after `ms` milliseconds. */
  nextConnection(ms?: number): Promise<RelayConnection>;
  /** Every connection so far, in order. */
  connections: RelayConnection[];
};

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export async function withFakeRelay(run: (relay: FakeRelay) => Promise<void>): Promise<void> {
  const connections: RelayConnection[] = [];
  const pending: RelayConnection[] = [];
  const waiters: Array<(connection: RelayConnection) => void> = [];
  const sockets = new Set<Duplex>();
  const server = http.createServer((_req, res) => { res.writeHead(426); res.end(); });
  server.on("upgrade", (req, socket) => {
    sockets.add(socket); socket.on("close", () => sockets.delete(socket));
    const key = req.headers["sec-websocket-key"];
    if (req.url !== "/device" || typeof key !== "string") { socket.end("HTTP/1.1 404 Not Found\r\n\r\n"); return; }
    const accept = crypto.createHash("sha1").update(key + GUID).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const connection = new RelayConnection(socket);
    connections.push(connection);
    readFrames(socket, connection);
    const waiter = waiters.shift();
    if (waiter) waiter(connection); else pending.push(connection);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const relay: FakeRelay = {
    url: `ws://127.0.0.1:${address.port}/device`,
    connections,
    nextConnection(ms = 2_000) {
      const ready = pending.shift();
      if (ready) return Promise.resolve(ready);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const index = waiters.indexOf(take);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error("fake relay: no Device connected in time"));
        }, ms);
        const take = (connection: RelayConnection) => { clearTimeout(timer); resolve(connection); };
        waiters.push(take);
      });
    },
  };
  try { await run(relay); }
  finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

// Client frames are always masked (RFC 6455 5.3). Fragments are joined.
function readFrames(socket: Duplex, connection: RelayConnection): void {
  let buffer = Buffer.alloc(0);
  let message: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const fin = (buffer[0]! & 0x80) !== 0, opcode = buffer[0]! & 0x0f, masked = (buffer[1]! & 0x80) !== 0;
      let length = buffer[1]! & 0x7f, offset = 2;
      if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
      else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
      const maskOffset = offset; if (masked) offset += 4;
      if (buffer.length < offset + length) return;
      const payload = Buffer.from(buffer.subarray(offset, offset + length));
      if (masked) for (let i = 0; i < payload.length; i++) payload[i]! ^= buffer[maskOffset + (i % 4)]!;
      buffer = buffer.subarray(offset + length);
      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        connection.write(0x8, payload.subarray(0, 2));
        connection.finish(code);
        socket.end();
        return;
      }
      if (opcode === 0x9) { connection.write(0xa, payload); continue; }
      if (opcode === 0xa) continue;
      if (opcode === 0x1 || opcode === 0x0) {
        message.push(payload);
        if (fin) { const whole = Buffer.concat(message); message = []; connection.received(whole); }
      }
    }
  });
}
