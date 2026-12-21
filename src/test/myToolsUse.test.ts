import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { it } from "node:test";
import { createApprovalQueue } from "../localToolApproval";
import { createRemoteAgentLog } from "../remoteAgentLog";
import { logDetailBlock, logListBlock } from "../remoteAgentLogView";
import { fixture } from "./fakeRouter";
import { fakeApprover, withDevice, withProject } from "./localDevice";
import { FAKE_CODE, mcpAnswer, withFakeVcstage, writeNoteText, type FakeVcstage } from "./fakeVcstage";

// `use_my_tool` through the Device link (ADR 0019): the check of VCStage, the student, then the run.

// The `/check` examples of VC-358. The vcstage repo holds the same files.
const REQUEST = fixture<Record<string, unknown>>("my-tools-check/request.json");
const PASSED = fixture<Record<string, unknown>>("my-tools-check/passed.json");
const MISSING = fixture<Record<string, unknown>>("my-tools-check/missing-values.json");

const DONE = { ok: true, tool_name: "order_snack", title: "登記點心", result: "已登記：小明，雞蛋糕" };
const QUESTION = "使用工具：登記點心（order_snack），名字：小明，點心：雞蛋糕";

/** A Project Folder with a running VCStage: `order_snack` passes the check, and a run works. */
async function withMyTools(run: (folder: string, vcstage: FakeVcstage) => Promise<void>) {
  await withProject({}, folder => withFakeVcstage(async vcstage => {
    vcstage.answerCheck = () => PASSED;
    vcstage.answerTool = () => DONE;
    await vcstage.writeNote(folder);
    await run(folder, vcstage);
  }));
}

const paths = (vcstage: FakeVcstage) => vcstage.requests.map(request => request.path);

it("use_my_tool checks, asks the student in Chinese, then runs the tool and gives the answer back unchanged", async () => {
  await withMyTools(async (folder, vcstage) => {
    const log = createRemoteAgentLog();
    const student = fakeApprover("approved");
    let pathsWhenAsked: string[] = [];
    const approver = { request: (...args: Parameters<typeof student.approver.request>) => { pathsWhenAsked = paths(vcstage); return student.approver.request(...args); } };
    await withDevice({ folder, log, approver }, async link => {
      assert.deepEqual(await link.call("use_my_tool", REQUEST, "m1"), { type: "result", id: "m1", ok: true, result: DONE });
    });
    assert.deepEqual(pathsWhenAsked, ["/check"]);
    assert.deepEqual(paths(vcstage), ["/check", "/mcp"]);
    assert.deepEqual(vcstage.requests[0]!.body, REQUEST);
    assert.deepEqual((vcstage.requests[1]!.body as { params: unknown }).params, { name: "use_my_tool", arguments: REQUEST, _meta: { "vcstage/call_id": PASSED.call_id } });
    assert.deepEqual(student.shown, [{ tool: "use_my_tool", title: "使用工具：登記點心（order_snack）", body: QUESTION, target: "登記點心（order_snack）", folder }]);
    assert.deepEqual(log.list().map(entry => [entry.tool, entry.target, entry.state, entry.approval]), [["use_my_tool", "登記點心（order_snack）", "done", "approved"]]);
  });
});

it("a check that does not pass goes to the Agent unchanged: the student is not asked and the tool does not run", async () => {
  const notFound = { ok: false, error: "tool_not_found", message: "沒有「登記點心」這個工具。", tools: [{ tool_name: "order_snack", title: "登記點心" }] };
  const invalid = { ok: false, error: "invalid_request", message: "要有 tool_name，而且 values 要是物件。" };
  // The last item is the values in the Remote Agent Log: as the Agent sent them.
  const cases: Array<[Record<string, unknown>, Record<string, unknown>, string, string]> = [
    [{ tool_name: "order_snack", values: { snack: "雞蛋糕", count: 2, hot: true } }, MISSING, "登記點心（order_snack）", "snack：雞蛋糕\ncount：2\nhot：是"],
    [{ tool_name: "登記點心", values: {} }, notFound, "登記點心", ""],
    // VCStage also judges these; VansPod has no rule of its own.
    [{ values: {} }, invalid, "", ""],
    [{ tool_name: 3 }, invalid, "", ""],
    [{ tool_name: "order_snack", values: "小明" }, invalid, "order_snack", "小明"],
    [{ tool_name: "order_snack", values: ["小明"] }, invalid, "order_snack", '["小明"]'],
  ];
  for (const [args, answer, target, values] of cases) {
    await withMyTools(async (folder, vcstage) => {
      vcstage.answerCheck = () => answer;
      const log = createRemoteAgentLog();
      const student = fakeApprover("approved");
      await withDevice({ folder, log, approver: student.approver }, async link => {
        assert.deepEqual(await link.call("use_my_tool", args, "m1"), { type: "result", id: "m1", ok: true, result: answer });
      });
      assert.equal(student.shown.length, 0);
      assert.deepEqual(paths(vcstage), ["/check"]);
      assert.deepEqual(vcstage.requests[0]!.body, args);
      assert.deepEqual(log.list().map(entry => [entry.target, entry.state, entry.approval]), [[target, "error", "none"]]);
      assert.equal(log.list()[0]!.values ?? "", values);
      const html = logDetailBlock(log.list()[0]);
      assert.match(html, /失敗/);
      assert.equal(html.includes("填入的值"), values !== "");
      assert.ok(html.includes(String(answer.message)));
    });
  }
});

it("the approval shows only the English name of a tool or a value that has no Chinese name, and every type of value", async () => {
  await withMyTools(async (folder, vcstage) => {
    vcstage.answerCheck = () => ({
      ok: true, tool_name: "set_price", title: "set_price",
      values: [
        { name: "price", label: "price", value: 12.5 }, { name: "count", label: "數量", value: 3 },
        { name: "hot", label: "加熱", value: true }, { name: "big", label: "大份", value: false },
      ],
    });
    const student = fakeApprover("denied");
    await withDevice({ folder, approver: student.approver }, async link => { await link.call("use_my_tool", { tool_name: "set_price" }); });
    assert.equal(student.shown[0]!.body, "使用工具：set_price，price：12.5，數量：3，加熱：是，大份：否");
  });
});

it("a tool with no values shows only its name", async () => {
  await withMyTools(async (folder, vcstage) => {
    vcstage.answerCheck = () => ({ ok: true, tool_name: "list_orders", title: "看訂單", values: [] });
    const student = fakeApprover("approved");
    await withDevice({ folder, approver: student.approver }, async link => { assert.equal((await link.call("use_my_tool", { tool_name: "list_orders" })).ok, true); });
    assert.equal(student.shown[0]!.body, "使用工具：看訂單（list_orders）");
  });
});

it("the tool does not run when the student denies it or the time runs out, and runs when the student allows it", async () => {
  for (const [outcome, error, message] of [["denied", "denied", "學生拒絕了，沒有使用工具。"], ["timeout", "approval_timeout", "學生在 2 分鐘內沒有決定，沒有使用工具。"]] as const) {
    await withMyTools(async (folder, vcstage) => {
      const log = createRemoteAgentLog();
      await withDevice({ folder, log, approver: fakeApprover(outcome).approver }, async link => {
        assert.deepEqual(await link.call("use_my_tool", REQUEST, "m1"), { type: "result", id: "m1", ok: false, error, message });
      });
      assert.deepEqual(paths(vcstage), ["/check"]);
      assert.deepEqual(log.list().map(entry => [entry.target, entry.state, entry.approval]), [["登記點心（order_snack）", "denied", outcome]]);
    });
  }
  await withMyTools(async (folder, vcstage) => {
    await withDevice({ folder, approver: fakeApprover("approved").approver }, async link => { await link.call("use_my_tool", REQUEST); });
    assert.deepEqual(paths(vcstage), ["/check", "/mcp"]);
  });
});

async function until(check: () => unknown) {
  for (let i = 0; i < 400 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(check(), "the condition did not become true");
}

it("without Auto Approval the student decides each call; during Auto Approval no call asks", async () => {
  await withMyTools(async (folder, vcstage) => {
    const queue = createApprovalQueue();
    const log = createRemoteAgentLog();
    await withDevice({ folder, log, approver: queue }, async link => {
      for (const _ of [1, 2]) {
        const reply = link.call("use_my_tool", REQUEST);
        await until(() => queue.shown());
        assert.equal(queue.shown()!.request.body, QUESTION);
        queue.decide(queue.shown()!.id, "approve");
        assert.equal((await reply).ok, true);
      }
      queue.startAutoApproval(undefined);
      let asked = false;
      queue.subscribe(shown => { asked ||= shown !== undefined; });
      assert.deepEqual((await link.call("use_my_tool", REQUEST)).result, DONE);
      assert.equal(asked, false);
    });
    queue.denyAll();
    assert.deepEqual(paths(vcstage), ["/check", "/mcp", "/check", "/mcp", "/check", "/mcp"]);
    assert.deepEqual(log.list().map(entry => entry.approval), ["auto", "approved", "approved"]);
  });
});

it("a cancel, or a lost relay connection, takes the waiting approval away and the tool does not run", async () => {
  for (const end of ["cancel", "drop"] as const) {
    await withMyTools(async (folder, vcstage) => {
      const queue = createApprovalQueue();
      const log = createRemoteAgentLog();
      await withDevice({ folder, log, approver: queue }, async link => {
        void link.call("use_my_tool", REQUEST, "m1").catch(() => {});
        await until(() => queue.shown());
        if (end === "cancel") link.cancel("m1"); else link.drop();
        await until(() => !queue.shown() && log.list()[0]!.endedAt);
      });
      assert.deepEqual(paths(vcstage), ["/check"], end);
      assert.deepEqual(log.list().map(entry => [entry.state, entry.approval]), [["refused", "cancelled"]], end);
    });
  }
});

it("a stop in VCStage takes only the approval of that call away, and its tool does not run", async () => {
  await withMyTools(async (folder, vcstage) => {
    const queue = createApprovalQueue();
    const log = createRemoteAgentLog();
    const stopped = new Set<unknown>();
    let checks = 0;
    vcstage.answerCheck = () => ({ ...PASSED, call_id: `call-${++checks}` });
    vcstage.answerStopped = body => ({ ok: true, stopped: stopped.has((body as { call_id: unknown }).call_id) });
    await withDevice({ folder, log, approver: queue }, async link => {
      const first = link.call("use_my_tool", REQUEST, "m1");
      await until(() => queue.shown());
      const shownFirst = queue.shown()!.id;
      const second = link.call("use_my_tool", REQUEST, "m2");
      await until(() => queue.shown()!.waiting === 1);
      stopped.add("call-1");
      assert.deepEqual(await first, { type: "result", id: "m1", ok: false, error: "denied", message: "這個呼叫已被取消，沒有使用工具。" });
      assert.notEqual(queue.shown()!.id, shownFirst);
      queue.decide(queue.shown()!.id, "approve");
      assert.deepEqual((await second).result, DONE);
    });
    const runs = vcstage.requests.filter(request => request.path === "/mcp");
    assert.deepEqual(runs.map(request => (request.body as { params: { _meta: unknown } }).params._meta), [{ "vcstage/call_id": "call-2" }]);
  });
});

it("a stop also takes away an approval that waits behind another one", async () => {
  await withMyTools(async (folder, vcstage) => {
    const queue = createApprovalQueue();
    let checks = 0;
    vcstage.answerCheck = () => ({ ...PASSED, call_id: `call-${++checks}` });
    vcstage.answerStopped = body => ({ ok: true, stopped: (body as { call_id: unknown }).call_id === "call-2" });
    await withDevice({ folder, approver: queue }, async link => {
      void link.call("use_my_tool", REQUEST, "m1").catch(() => {});
      await until(() => queue.shown());
      const shownFirst = queue.shown()!.id;
      assert.equal((await link.call("use_my_tool", REQUEST, "m2")).error, "denied");
      assert.equal(queue.shown()!.id, shownFirst);
      queue.denyAll();
    });
  });
});

it("the approval stays when VCStage does not say that the call is stopped", async () => {
  // The undefined one is a VCStage with no `/stopped`. The last one also gives no call_id, so VansPod does not ask.
  const cases: Array<[string, FakeVcstage["answerStopped"], boolean]> = [
    ["not stopped", () => ({ ok: true, stopped: false }), true],
    ["an error", () => ({ ok: false, stopped: true }), true],
    ["another shape", () => ({ ok: true }), true],
    ["no such entry", undefined, true],
    ["no call_id", undefined, false],
  ];
  await Promise.all(cases.map(([label, answerStopped, hasCallId]) => withMyTools(async (folder, vcstage) => {
    const { call_id: _, ...older } = PASSED;
    vcstage.answerCheck = () => (hasCallId ? PASSED : older);
    vcstage.answerStopped = answerStopped;
    const queue = createApprovalQueue();
    await withDevice({ folder, approver: queue }, async link => {
      const reply = link.call("use_my_tool", REQUEST);
      await until(() => queue.shown());
      if (hasCallId) await until(() => paths(vcstage).filter(path => path === "/stopped").length >= 2);
      else await new Promise(resolve => setTimeout(resolve, 1_200));
      assert.ok(queue.shown(), label);
      queue.decide(queue.shown()!.id, "approve");
      assert.deepEqual((await reply).result, DONE, label);
    });
    assert.equal(paths(vcstage).includes("/stopped"), hasCallId, label);
    const run = vcstage.requests.at(-1)!.body as { params: Record<string, unknown> };
    assert.equal("_meta" in run.params, hasCallId, label);
  })));
});

it("VansPod stops asking about the stop when the student has decided", async () => {
  await withMyTools(async (folder, vcstage) => {
    vcstage.answerStopped = () => ({ ok: true, stopped: false });
    const queue = createApprovalQueue();
    await withDevice({ folder, approver: queue }, async link => {
      const reply = link.call("use_my_tool", REQUEST);
      await until(() => paths(vcstage).includes("/stopped"));
      queue.decide(queue.shown()!.id, "deny");
      await reply;
      const asked = vcstage.requests.length;
      await new Promise(resolve => setTimeout(resolve, 1_200));
      assert.equal(vcstage.requests.length, asked);
    });
  });
});

it("a call that VCStage refuses because of a stop goes to the Agent unchanged", async () => {
  const refused = { ok: false, error: "stopped", message: "使用者在 VCStage 按了「停止」。" };
  await withMyTools(async (folder, vcstage) => {
    vcstage.answerTool = () => refused;
    await withDevice({ folder, approver: fakeApprover("approved").approver }, async link => {
      assert.deepEqual((await link.call("use_my_tool", REQUEST)).result, refused);
    });
  });
});

it("a cancel during the check ends the connection to VCStage, and nobody is asked", async () => {
  await withMyTools(async (folder, vcstage) => {
    vcstage.answerCheck = () => new Promise(() => {});
    const student = fakeApprover("approved");
    await withDevice({ folder, approver: student.approver }, async link => {
      void link.call("use_my_tool", REQUEST, "m1").catch(() => {});
      await until(() => vcstage.requests.length === 1);
      link.cancel("m1");
      await vcstage.disconnected;
    });
    assert.equal(student.shown.length, 0);
    assert.deepEqual(paths(vcstage), ["/check"]);
  });
});

it("a cancel, or a lost relay connection, during the run ends the connection to VCStage", async () => {
  for (const end of ["cancel", "drop"] as const) {
    await withMyTools(async (folder, vcstage) => {
      vcstage.answerTool = () => new Promise(() => {});
      await withDevice({ folder, approver: fakeApprover("approved").approver }, async link => {
        void link.call("use_my_tool", REQUEST, "m1").catch(() => {});
        await until(() => vcstage.requests.length === 2);
        if (end === "cancel") link.cancel("m1"); else link.drop();
        await vcstage.disconnected;
      });
    });
  }
});

it("a run with no answer in time answers failed, and says that the tool may have done a part and must not be tried again", async () => {
  await withMyTools(async (folder, vcstage) => {
    vcstage.answerTool = () => new Promise(() => {});
    const log = createRemoteAgentLog();
    await withDevice({ folder, log, approver: fakeApprover("approved").approver, vcstageRunTimeoutMs: 200 }, async link => {
      const reply = await link.call("use_my_tool", REQUEST);
      assert.equal(reply.error, "failed");
      assert.match(String(reply.message), /可能已經做了一部分，不可以自己再試一次/);
    });
    await vcstage.disconnected;
    assert.equal(log.list()[0]!.state, "error");
  });
});

/** A student who allows the call after `before` ran, so `before` happens between the check and the run. */
const allowAfter = (before: () => Promise<void> | void) => ({ request: async () => { await before(); return "approved" as const; } });

const NO_FULL_ANSWER = /^沒有收到 VCStage 的完整回答。工具可能已經做了一部分，不可以自己再試一次。/;

it("a connection that is lost during the run answers failed, and says that the tool may have done a part and must not be tried again", async () => {
  for (const lost of ["before the answer", "in the middle of the answer"] as const) {
    await withMyTools(async (folder, vcstage) => {
      vcstage.answerTool = () => new Promise(() => {});
      const approver = allowAfter(() => {
        if (lost === "in the middle of the answer") vcstage.raw = { status: 200, text: '{"jsonrpc"', headers: { "Content-Length": "500" } };
      });
      const log = createRemoteAgentLog();
      await withDevice({ folder, log, approver }, async link => {
        const call = link.call("use_my_tool", REQUEST);
        await until(() => vcstage.requests.length === 2);
        if (lost === "before the answer") vcstage.dropConnections();
        const reply = await call;
        assert.equal(reply.error, "failed", lost);
        assert.match(String(reply.message), NO_FULL_ANSWER);
      });
      assert.deepEqual(paths(vcstage), ["/check", "/mcp"]);
      assert.equal(log.list()[0]!.state, "error");
    });
  }
});

it("a bad answer to the run answers failed, and says that the tool may have done a part and must not be tried again", async () => {
  const answers: NonNullable<FakeVcstage["raw"]>[] = [
    { status: 500, text: "{}" },
    { status: 200, text: "<html></html>" },
    { status: 200, text: JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "Internal error" } }) },
    { status: 200, text: mcpAnswer("not JSON") },
    { status: 200, text: mcpAnswer(JSON.stringify({ result: "已登記" })) },
  ];
  for (const answer of answers) {
    await withMyTools(async (folder, vcstage) => {
      await withDevice({ folder, approver: allowAfter(() => { vcstage.raw = answer; }) }, async link => {
        const reply = await link.call("use_my_tool", REQUEST);
        assert.equal(reply.error, "failed", answer.text);
        assert.match(String(reply.message), NO_FULL_ANSWER);
      });
      assert.deepEqual(paths(vcstage), ["/check", "/mcp"]);
    });
  }
});

it("a run that VCStage surely did not start answers vcstage_not_running", async () => {
  let endedPort = 0;
  await withFakeVcstage(async ended => { endedPort = ended.port; });
  const cases: Array<[string, (folder: string, vcstage: FakeVcstage) => Promise<void> | void, string[]]> = [
    ["refused", (folder, vcstage) => vcstage.writeNote(folder, { port: endedPort }), ["/check"]],
    ["no note", folder => fs.rm(path.join(folder, ".vcstage"), { recursive: true }), ["/check"]],
    ["bad note", folder => writeNoteText(folder, "{"), ["/check"]],
    ["401", (_folder, vcstage) => { vcstage.code = "the-code-of-a-newer-start"; }, ["/check", "/mcp"]],
  ];
  for (const [label, before, requests] of cases) {
    await withMyTools(async (folder, vcstage) => {
      await withDevice({ folder, approver: allowAfter(() => before(folder, vcstage)) }, async link => {
        assert.equal((await link.call("use_my_tool", REQUEST)).error, "vcstage_not_running", label);
      });
      assert.deepEqual(paths(vcstage), requests, label);
    });
  }
});

it("a VCStage that does not answer the check as expected answers vcstage_not_running, and nobody is asked", async () => {
  const answers: unknown[] = [{ ok: true }, { ...PASSED, title: undefined }, { ...PASSED, values: undefined }, { ...PASSED, values: [{ name: "name", label: "名字" }] }, { title: "x" }, null];
  for (const answer of answers) {
    await withMyTools(async (folder, vcstage) => {
      vcstage.answerCheck = () => answer;
      const student = fakeApprover("approved");
      await withDevice({ folder, approver: student.approver }, async link => {
        assert.equal((await link.call("use_my_tool", REQUEST)).error, "vcstage_not_running", JSON.stringify(answer));
      });
      assert.equal(student.shown.length, 0);
      assert.deepEqual(paths(vcstage), ["/check"]);
    });
  }
  await withProject({}, async folder => {
    const log = createRemoteAgentLog();
    await withDevice({ folder, log }, async link => { assert.equal((await link.call("use_my_tool", REQUEST)).error, "vcstage_not_running"); });
    assert.equal(log.list()[0]!.values, "name：小明\nsnack：雞蛋糕");
  });
});

it("a check that VCStage answers with another status or with no JSON answers vcstage_not_running, and nobody is asked", async () => {
  for (const raw of [{ status: 500, text: "{}" }, { status: 401, text: "{}" }, { status: 200, text: "<html></html>" }]) {
    await withMyTools(async (folder, vcstage) => {
      vcstage.raw = raw;
      const student = fakeApprover("approved");
      await withDevice({ folder, approver: student.approver }, async link => {
        assert.equal((await link.call("use_my_tool", REQUEST)).error, "vcstage_not_running", raw.text);
      });
      assert.equal(student.shown.length, 0);
      assert.deepEqual(paths(vcstage), ["/check"]);
    });
  }
});

it("a tool that fails during the run goes to the Agent unchanged, and the Remote Agent Log marks it as failed", async () => {
  await withMyTools(async (folder, vcstage) => {
    const failed = { ok: false, error: "tool_failed", message: "工具執行時出錯。", file: "tools/order_snack.py", line: 8 };
    vcstage.answerTool = () => failed;
    const log = createRemoteAgentLog();
    await withDevice({ folder, log, approver: fakeApprover("approved").approver }, async link => {
      const reply = await link.call("use_my_tool", REQUEST);
      assert.equal(reply.ok, true);
      assert.deepEqual(reply.result, failed);
    });
    assert.equal(log.list()[0]!.state, "error");
    assert.match(logDetailBlock(log.list()[0]), /工具執行時出錯。/);
  });
});

it("the Remote Agent Log page shows the name of the My Tool, the values and the result", async () => {
  await withMyTools(async folder => {
    const log = createRemoteAgentLog();
    await withDevice({ folder, log, approver: fakeApprover("approved").approver }, async link => { await link.call("use_my_tool", REQUEST); });
    const row = logListBlock({ entries: log.list(), dropped: 0 });
    assert.match(row, /使用我的工具/);
    assert.match(row, /登記點心（order_snack）/);
    const html = logDetailBlock(log.list()[0]);
    assert.match(html, /<dt>我的工具<\/dt><dd>登記點心（order_snack）<\/dd>/);
    assert.match(html, /名字：小明\n點心：雞蛋糕/);
    assert.match(html, /已登記：小明，雞蛋糕/);
  });
});

it("the Remote Agent Log keeps no result that holds a private key, and the Agent still receives it", async () => {
  const KEY = "-----BEGIN PRIVATE KEY-----\nmy-secret\n-----END PRIVATE KEY-----\n";
  for (const answer of [{ ...DONE, result: KEY }, { ok: false, error: "tool_failed", message: KEY }]) {
    await withMyTools(async (folder, vcstage) => {
      vcstage.answerTool = () => answer;
      const log = createRemoteAgentLog();
      await withDevice({ folder, log, approver: fakeApprover("approved").approver }, async link => {
        assert.deepEqual((await link.call("use_my_tool", REQUEST)).result, answer);
      });
      const entry = log.list()[0]!;
      assert.equal(entry.state, answer.ok ? "done" : "error");
      assert.doesNotMatch(JSON.stringify(entry), /my-secret/);
      assert.match(logDetailBlock(entry), /名字：小明[\s\S]*不顯示結果/);
    });
  }
});

it("the code is not in the approval, the Remote Agent Log, an error or an answer", async () => {
  await withMyTools(async (folder, vcstage) => {
    const log = createRemoteAgentLog();
    const student = fakeApprover("approved");
    const replies: unknown[] = [];
    await withDevice({ folder, log, approver: student.approver, vcstageRunTimeoutMs: 200 }, async link => {
      const use = async () => { replies.push(await link.call("use_my_tool", REQUEST)); };
      await use();
      vcstage.answerTool = () => new Promise(() => {});
      await use();
      vcstage.raw = { status: 200, text: mcpAnswer("not JSON") };
      await use();
      vcstage.raw = undefined;
      vcstage.code = "the-code-of-a-newer-start";
      await use();
    });
    assert.deepEqual(replies.map(reply => (reply as { error?: string }).error), [undefined, "failed", "vcstage_not_running", "vcstage_not_running"]);
    assert.equal(vcstage.requests[0]!.headers["x-vcstage-code"], FAKE_CODE);
    assert.ok(!JSON.stringify([replies, student.shown, log.list()]).includes(FAKE_CODE));
  });
});
