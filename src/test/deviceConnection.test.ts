import assert from "node:assert/strict";
import { it } from "node:test";
import { createDeviceConnection, type DeviceStatus, type LocalToolHandler } from "../deviceConnection";
import { withFakeRelay } from "./fakeRelay";

const KEY = "vcr_sk_student";

function device(url: string, options: { handle?: LocalToolHandler; name?: string } = {}) {
  const changes: DeviceStatus[] = [];
  const connection = createDeviceConnection({
    url,
    device: options.name ?? "ALICE-LAPTOP",
    handle: options.handle ?? (async () => ({ ok: true, result: {} })),
    retry: { firstMs: 20, maxMs: 80 },
    onChange: status => changes.push(status),
  });
  const until = async (state: DeviceStatus["state"]) => {
    for (let i = 0; i < 200 && connection.status().state !== state; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(connection.status().state, state);
  };
  return { connection, changes, until };
}

it("a Device is off until started, then says hello with its key and name", async () => {
  await withFakeRelay(async relay => {
    const { connection, until } = device(relay.url);
    assert.equal(connection.status().state, "off");
    connection.start(KEY);
    const link = await relay.nextConnection();
    assert.deepEqual(await link.accept(), { type: "hello", api_key: KEY, device: "ALICE-LAPTOP" });
    await until("connected");
    assert.equal(connection.status().on, true);
    connection.stop();
    assert.equal(connection.status().state, "off");
    assert.equal(connection.status().on, false);
    assert.equal(await link.closed, 1000);
  });
});

it("calls are answered by id, in any order, and a thrown tool becomes failed", async () => {
  await withFakeRelay(async relay => {
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>(resolve => { releaseSlow = resolve; });
    const { connection, until } = device(relay.url, {
      async handle(tool, args) {
        if (tool === "slow") { await slowGate; return { ok: true, result: "slow" }; }
        if (tool === "boom") throw new Error("disk full");
        return { ok: true, result: { tool, args } };
      },
    });
    connection.start(KEY);
    const link = await relay.nextConnection();
    await link.accept();
    await until("connected");
    link.sendText("not json");
    link.send({ type: "something-else" });
    link.send({ type: "call", id: "a", tool: "slow", arguments: {} });
    link.send({ type: "call", id: "b", tool: "echo", arguments: { path: "main.py" } });
    assert.deepEqual(await link.next(), { type: "result", id: "b", ok: true, result: { tool: "echo", args: { path: "main.py" } } });
    releaseSlow();
    assert.deepEqual(await link.next(), { type: "result", id: "a", ok: true, result: "slow" });
    const failed = await link.call("boom");
    assert.equal(failed.ok, false);
    assert.equal(failed.error, "failed");
    assert.match(String(failed.message), /disk full/);
    connection.stop();
  });
});

it("the list_refresh mark next to the arguments goes to the tool, and only true counts", async () => {
  await withFakeRelay(async relay => {
    const { connection, until } = device(relay.url, {
      async handle(tool, args, _signal, listRefresh) { return { ok: true, result: { tool, args, listRefresh } }; },
    });
    connection.start(KEY);
    const link = await relay.nextConnection();
    await link.accept();
    await until("connected");
    const seen = async (frame: Record<string, unknown>) => {
      link.send({ type: "call", id: "a", tool: "list_my_tools", arguments: {}, ...frame });
      return (await link.next()).result;
    };
    assert.deepEqual(await seen({ list_refresh: true }), { tool: "list_my_tools", args: {}, listRefresh: true });
    assert.deepEqual(await seen({}), { tool: "list_my_tools", args: {}, listRefresh: false });
    // An agent fills only the arguments, so a mark in them is not the mark of the relay.
    assert.deepEqual(await seen({ arguments: { list_refresh: true } }), { tool: "list_my_tools", args: { list_refresh: true }, listRefresh: false });
    for (const mark of [false, "true", 1, null]) {
      assert.deepEqual(await seen({ list_refresh: mark }), { tool: "list_my_tools", args: {}, listRefresh: false }, String(mark));
    }
    connection.stop();
  });
});

it("a cancel stops the waiting call, and its late answer is not sent", async () => {
  await withFakeRelay(async relay => {
    let aborted = false;
    let finish!: () => void;
    const { connection, until } = device(relay.url, {
      async handle(tool, _args, signal) {
        if (tool !== "slow") return { ok: true, result: tool };
        signal.addEventListener("abort", () => { aborted = true; });
        await new Promise<void>(resolve => { finish = resolve; });
        return { ok: true, result: "late" };
      },
    });
    connection.start(KEY);
    const link = await relay.nextConnection();
    await link.accept();
    await until("connected");
    link.send({ type: "call", id: "x", tool: "slow", arguments: {} });
    await new Promise(resolve => setTimeout(resolve, 20));
    link.cancel("x");
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(aborted, true);
    finish();
    // The next frame is the answer to a later call, not the cancelled one.
    assert.deepEqual(await link.call("echo"), { type: "result", id: "call-1", ok: true, result: "echo" });
    connection.stop();
  });
});

it("a dropped connection is retried with a growing delay while the switch stays on", async () => {
  await withFakeRelay(async relay => {
    const { connection, changes, until } = device(relay.url);
    connection.start(KEY);
    (await relay.nextConnection()).drop();
    await until("retrying");
    const second = await relay.nextConnection();
    second.close(1012, "restart");
    const third = await relay.nextConnection();
    await third.refuse("unavailable", "暫時無法確認金鑰", 4503);
    const fourth = await relay.nextConnection();
    assert.equal((await fourth.accept()).api_key, KEY);
    await until("connected");
    const waits = changes.filter(status => status.state === "retrying").map(status => status.retryInMs);
    assert.deepEqual(waits, [20, 40, 80]);
    assert.equal(changes.find(status => status.retryInMs === 80)?.message, "暫時無法確認金鑰");
    // After a welcome the delay starts small again.
    fourth.drop();
    await until("retrying");
    assert.equal(connection.status().retryInMs, 20);
    connection.stop();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(relay.connections.length, 4);
    assert.equal(connection.status().state, "off");
  });
});

it("a refused key turns the switch off with the relay's message and is not retried", async () => {
  await withFakeRelay(async relay => {
    const { connection, until } = device(relay.url);
    connection.start(KEY);
    await (await relay.nextConnection()).refuse("not_started", "這堂課還沒開始");
    await until("off");
    assert.deepEqual(connection.status(), { on: false, state: "off", device: "ALICE-LAPTOP", message: "這堂課還沒開始" });
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(relay.connections.length, 1);
  });
});

it("a connection replaced by a newer one from the same computer does not reconnect", async () => {
  await withFakeRelay(async relay => {
    const { connection, until } = device(relay.url);
    connection.start(KEY);
    const link = await relay.nextConnection();
    await link.accept();
    await until("connected");
    link.close(4409, "replaced");
    await until("off");
    assert.match(connection.status().message ?? "", /較新的連線/);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(relay.connections.length, 1);
  });
});

it("the computer name is trimmed to what the relay accepts", async () => {
  await withFakeRelay(async relay => {
    const { connection } = device(relay.url, { name: `  ${"X".repeat(70)}  ` });
    connection.start(KEY);
    const hello = await (await relay.nextConnection()).accept();
    assert.equal(hello.device, "X".repeat(64));
    connection.stop();
  });
});
