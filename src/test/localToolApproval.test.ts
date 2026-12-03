import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { it } from "node:test";
import { createApprovalQueue, type ApprovalQueue, type ShownApproval } from "../localToolApproval";
import { withDevice, withProject } from "./localDevice";
import type { RelayFrame } from "./fakeRelay";

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function shownWhen(queue: ApprovalQueue, check: (shown: ShownApproval) => boolean): Promise<ShownApproval> {
  for (let i = 0; i < 400; i++) {
    const shown = queue.shown();
    if (shown && check(shown)) return shown;
    await pause(5);
  }
  throw new Error("no matching approval was shown");
}

const titled = (name: string) => (shown: ShownApproval) => shown.request.title.includes(name);

it("approvals wait in one queue and are shown one at a time with a count of the others", async () => {
  await withProject({}, async folder => {
    const queue = createApprovalQueue();
    await withDevice({ folder, approver: queue }, async link => {
      const names = ["a.py", "b.py", "c.py"];
      const replies = names.map(name => link.call("write_file", { path: name, content: name }, name));
      const first = await shownWhen(queue, shown => shown.waiting === 2);
      await pause(30);
      assert.equal(queue.shown()?.id, first.id);
      assert.deepEqual(await fs.readdir(folder), []);
      assert.equal(queue.decide(first.id, "approve"), true);
      const second = await shownWhen(queue, shown => shown.id !== first.id);
      assert.equal(second.waiting, 1);
      assert.equal(queue.decide(second.id, "deny"), true);
      const third = await shownWhen(queue, shown => shown.id !== second.id);
      assert.equal(third.waiting, 0);
      assert.equal(queue.decide(third.id, "approve"), true);
      const nameOf = (shown: ShownApproval) => names.find(name => shown.request.title.includes(name))!;
      const outcome = new Map((await Promise.all(replies) as RelayFrame[]).map(reply => [reply.id, reply.ok ? "written" : reply.error]));
      assert.deepEqual([outcome.get(nameOf(first)), outcome.get(nameOf(second)), outcome.get(nameOf(third))], ["written", "denied", "written"]);
      assert.deepEqual((await fs.readdir(folder)).sort(), [nameOf(first), nameOf(third)].sort());
      assert.equal(queue.shown(), undefined);
    });
  });
});

it("the time limit starts when an approval is shown, and a time-out answers approval_timeout", async () => {
  await withProject({}, async folder => {
    const queue = createApprovalQueue({ timeoutMs: 300 });
    await withDevice({ folder, approver: queue }, async link => {
      const firstReply = link.call("write_file", { path: "a.py", content: "a" }, "a");
      const first = await shownWhen(queue, titled("a.py"));
      const secondReply = link.call("write_file", { path: "b.py", content: "b" }, "b");
      await shownWhen(queue, shown => shown.waiting === 1);
      assert.equal(first.expiresAt - first.shownAt, 300);
      await pause(200);
      queue.decide(first.id, "approve");
      const second = await shownWhen(queue, titled("b.py"));
      assert.ok(second.shownAt >= first.shownAt + 200);
      assert.equal(second.expiresAt - second.shownAt, 300);
      // 300 ms after b was queued, but b was shown later: it still waits.
      await pause(150);
      assert.equal(queue.shown()?.id, second.id);
      const reply = await secondReply;
      assert.equal(reply.error, "approval_timeout");
      assert.ok(Date.now() >= second.expiresAt);
      assert.equal((await firstReply).ok, true);
      assert.deepEqual(await fs.readdir(folder), ["a.py"]);
      assert.equal(queue.shown(), undefined);
    });
  });
});

it("the first decision wins, later decisions on the same approval do nothing, and listeners hear each change", async () => {
  await withProject({}, async folder => {
    const queue = createApprovalQueue();
    const heard: Array<string | undefined> = [];
    const unsubscribe = queue.subscribe(shown => heard.push(shown?.request.title));
    await withDevice({ folder, approver: queue }, async link => {
      const reply = link.call("write_file", { path: "a.py", content: "a" });
      const shown = await shownWhen(queue, titled("a.py"));
      assert.equal(queue.decide(shown.id, "deny"), true);
      assert.equal(queue.decide(shown.id, "approve"), false);
      assert.equal(queue.decide("no-such-id", "approve"), false);
      assert.equal((await reply).error, "denied");
      assert.deepEqual(await fs.readdir(folder), []);
      assert.deepEqual(heard, ["寫入新檔案 a.py", undefined]);
    });
    unsubscribe();
  });
});

it("denyAll denies the shown approval and every waiting one, and says that Local Tool Access was turned off", async () => {
  await withProject({}, async folder => {
    const queue = createApprovalQueue();
    await withDevice({ folder, approver: queue }, async link => {
      const replies = ["a.py", "b.py"].map(name => link.call("write_file", { path: name, content: name }, name));
      await shownWhen(queue, shown => shown.waiting === 1);
      queue.denyAll();
      for (const reply of await Promise.all(replies)) {
        assert.equal(reply.error, "denied");
        assert.match(String(reply.message), /學生關閉了「允許 Agent 使用這台電腦」/);
      }
      assert.equal(queue.shown(), undefined);
      assert.deepEqual(await fs.readdir(folder), []);
    });
  });
});

it("a call that the relay cancels leaves the queue, and the next approval is shown", async () => {
  await withProject({}, async folder => {
    const queue = createApprovalQueue();
    await withDevice({ folder, approver: queue }, async link => {
      void link.call("write_file", { path: "a.py", content: "a" }, "a").catch(() => {});
      const first = await shownWhen(queue, titled("a.py"));
      const secondReply = link.call("write_file", { path: "b.py", content: "b" }, "b");
      await shownWhen(queue, shown => shown.waiting === 1);
      link.cancel("a");
      const second = await shownWhen(queue, titled("b.py"));
      assert.equal(queue.decide(first.id, "approve"), false);
      queue.decide(second.id, "approve");
      assert.equal((await secondReply).ok, true);
      assert.deepEqual(await fs.readdir(folder), ["b.py"]);
    });
  });
});
