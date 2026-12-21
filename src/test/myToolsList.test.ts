import assert from "node:assert/strict";
import { it } from "node:test";
import { createApprovalQueue } from "../localToolApproval";
import { createRemoteAgentLog } from "../remoteAgentLog";
import { logDetailBlock } from "../remoteAgentLogView";
import { fakeApprover, withDevice, withProject } from "./localDevice";
import { FAKE_CODE, mcpAnswer, withFakeVcstage, writeNoteText, type FakeVcstage } from "./fakeVcstage";

// `list_my_tools` through the Device link (ADR 0019): VansPod passes it to the VCStage of the Project Folder.

const LIST = {
  ok: true,
  tools: [
    {
      tool_name: "order_snack", title: "登記點心", purpose: "幫一位同學登記一份點心。", usable: true,
      values: [{ name: "name", label: "名字", type: "text", required: true }],
    },
    { tool_name: "bad_tool", title: "bad_tool", purpose: "", values: [], usable: false, file: "tools/bad_tool.py", line: 3, reason: "少了冒號" },
  ],
};

it("list_my_tools gives the answer of the VCStage in the Project Folder unchanged, with no Local Tool Approval", async () => {
  await withProject({}, folder => withFakeVcstage(async vcstage => {
    vcstage.answerTool = () => LIST;
    await vcstage.writeNote(folder);
    const log = createRemoteAgentLog();
    const student = fakeApprover("denied");
    await withDevice({ folder, log, approver: student.approver }, async link => {
      assert.deepEqual(await link.call("list_my_tools", {}, "m1"), { type: "result", id: "m1", ok: true, result: LIST });
    });
    assert.equal(student.shown.length, 0);
    assert.deepEqual(log.list().map(entry => [entry.tool, entry.target, entry.state, entry.approval]), [["list_my_tools", "", "done", "none"]]);
    assert.equal(vcstage.requests.length, 1);
    const [request] = vcstage.requests;
    assert.equal(request!.headers["x-vcstage-code"], FAKE_CODE);
    assert.equal(request!.headers.origin, undefined);
    assert.deepEqual((request!.body as { params: unknown }).params, { name: "list_my_tools", arguments: {} });
  }));
});

const NOT_RUNNING = "連不到這個資料夾的 VCStage 工具。請確認 VansPod 選的是 VCStage 資料夾，再重新執行 `uv run app`。還是不行時，請看終端機的訊息。";

/** Calls list_my_tools once and checks the vcstage_not_running answer, with no code in the answer or the log. */
async function refusesAsNotRunning(folder: string, label: string, vcstageAnswerTimeoutMs?: number) {
  const log = createRemoteAgentLog();
  await withDevice({ folder, log, ...(vcstageAnswerTimeoutMs ? { vcstageAnswerTimeoutMs } : {}) }, async link => {
    const reply = await link.call("list_my_tools", {}, "m1");
    assert.deepEqual(reply, { type: "result", id: "m1", ok: false, error: "vcstage_not_running", message: NOT_RUNNING }, label);
  });
  assert.equal(log.list()[0]!.state, "error", label);
  assert.ok(!JSON.stringify(log.list()).includes(FAKE_CODE), label);
}

it("list_my_tools reads the note again for each call", async () => {
  await withProject({}, folder => withFakeVcstage(async first => {
    await withFakeVcstage(async second => {
      first.answerTool = () => ({ ok: true, tools: [], message: "first" });
      second.answerTool = () => ({ ok: true, tools: [], message: "second" });
      second.code = "another-code";
      await withDevice({ folder }, async link => {
        const message = async () => ((await link.call("list_my_tools")).result as { message?: string } | undefined)?.message;
        assert.equal(await message(), undefined);
        await first.writeNote(folder);
        assert.equal(await message(), "first");
        await second.writeNote(folder);
        assert.equal(await message(), "second");
      });
    });
  }));
});

it("the address is always 127.0.0.1, also when the note names another host", async () => {
  await withProject({}, folder => withFakeVcstage(async vcstage => {
    await vcstage.writeNote(folder, { host: "vcstage.invalid", url: "http://vcstage.invalid/mcp" });
    await withDevice({ folder }, async link => {
      assert.equal((await link.call("list_my_tools")).ok, true);
    });
    assert.equal(vcstage.requests[0]!.headers.host, `127.0.0.1:${vcstage.port}`);
  }));
});

it("no note, or a note that is not right, answers vcstage_not_running", async () => {
  await withProject({}, folder => withFakeVcstage(async vcstage => {
    await refusesAsNotRunning(folder, "no note");
    const { port } = vcstage;
    for (const text of ["", "{", "null", "[]", JSON.stringify({ port }), JSON.stringify({ code: FAKE_CODE }), JSON.stringify({ port, code: "" }),
      JSON.stringify({ port: String(port), code: FAKE_CODE }), JSON.stringify({ port: 70_000, code: FAKE_CODE }), JSON.stringify({ port, code: `${FAKE_CODE}\n` })]) {
      await writeNoteText(folder, text);
      await refusesAsNotRunning(folder, `note: ${text}`);
    }
    assert.equal(vcstage.requests.length, 0);
  }));
});

it("a VCStage that has ended answers vcstage_not_running", async () => {
  await withProject({}, async folder => {
    await withFakeVcstage(vcstage => vcstage.writeNote(folder));
    await refusesAsNotRunning(folder, "ended");
  });
});

it("a wrong code (HTTP 401) answers vcstage_not_running", async () => {
  await withProject({}, folder => withFakeVcstage(async vcstage => {
    await vcstage.writeNote(folder);
    vcstage.code = "the-code-of-a-newer-start";
    await refusesAsNotRunning(folder, "401");
    assert.equal(vcstage.requests.length, 1);
  }));
});

it("an answer that is not the expected JSON answers vcstage_not_running", async () => {
  await withProject({}, folder => withFakeVcstage(async vcstage => {
    await vcstage.writeNote(folder);
    const answers: NonNullable<FakeVcstage["raw"]>[] = [
      { status: 500, text: mcpAnswer(JSON.stringify(LIST)) },
      { status: 307, text: "", headers: { Location: `http://127.0.0.1:${vcstage.port}/mcp` } },
      { status: 200, text: "<html></html>" },
      { status: 200, text: "{}" },
      { status: 200, text: JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Unknown tool" } }) },
      { status: 200, text: mcpAnswer("Unknown tool: list_my_tools") },
      { status: 200, text: mcpAnswer("null") },
      { status: 200, text: mcpAnswer(JSON.stringify({ tools: [] })) },
    ];
    for (const answer of answers) {
      vcstage.raw = answer;
      await refusesAsNotRunning(folder, `answer: ${answer.status} ${answer.text}`);
    }
    assert.equal(vcstage.requests.length, answers.length);
    vcstage.raw = { status: 200, text: mcpAnswer(JSON.stringify(LIST)) };
    await withDevice({ folder }, async link => assert.deepEqual((await link.call("list_my_tools")).result, LIST));
  }));
});

it("a VCStage that answers too late answers vcstage_not_running, and the connection ends", async () => {
  await withProject({}, folder => withFakeVcstage(async vcstage => {
    await vcstage.writeNote(folder);
    vcstage.answerTool = () => new Promise(() => {});
    await refusesAsNotRunning(folder, "too late", 200);
    await vcstage.disconnected;
  }));
});

it("a cancel from the relay ends the connection to VCStage", async () => {
  await withProject({}, folder => withFakeVcstage(async vcstage => {
    await vcstage.writeNote(folder);
    const asked = new Promise<void>(resolve => { vcstage.answerTool = () => { resolve(); return new Promise(() => {}); }; });
    await withDevice({ folder }, async link => {
      void link.call("list_my_tools", {}, "m1").catch(() => {});
      await asked;
      link.cancel("m1");
      await vcstage.disconnected;
    });
  }));
});

/** The `call` that vans-mcp-server sends when it reads the list by itself (vans-mcp-server ADR 0007). */
const LIST_REFRESH = { type: "call", id: "r1", tool: "list_my_tools", arguments: {}, list_refresh: true };

it("a list_my_tools with the list_refresh mark gets the same answer but is not in the Remote Agent Log; one with no mark is", async () => {
  await withProject({}, folder => withFakeVcstage(async vcstage => {
    vcstage.answerTool = () => LIST;
    await vcstage.writeNote(folder);
    const log = createRemoteAgentLog();
    let changes = 0;
    log.subscribe(() => { changes += 1; });
    await withDevice({ folder, log }, async link => {
      link.send(LIST_REFRESH);
      assert.deepEqual(await link.next(), { type: "result", id: "r1", ok: true, result: LIST });
      assert.deepEqual(log.list(), []);
      assert.equal(changes, 0);
      assert.deepEqual((await link.call("list_my_tools")).result, LIST);
      assert.deepEqual(log.list().map(entry => [entry.tool, entry.state]), [["list_my_tools", "done"]]);
    });
    assert.equal(vcstage.requests.length, 2);
  }));
});

it("a list_my_tools with the list_refresh mark that is refused or fails is not in the Remote Agent Log", async () => {
  await withProject({}, async folder => {
    const log = createRemoteAgentLog();
    await withDevice({ log }, async link => {
      link.send(LIST_REFRESH);
      assert.equal((await link.next()).error, "no_project_folder");
    });
    await withDevice({ folder, log }, async link => {
      link.send(LIST_REFRESH);
      assert.deepEqual(await link.next(), { type: "result", id: "r1", ok: false, error: "vcstage_not_running", message: NOT_RUNNING });
    });
    assert.deepEqual(log.list(), []);
  });
});

it("a cancel of a list_my_tools with the list_refresh mark ends the connection to VCStage", async () => {
  await withProject({}, folder => withFakeVcstage(async vcstage => {
    await vcstage.writeNote(folder);
    const asked = new Promise<void>(resolve => { vcstage.answerTool = () => { resolve(); return new Promise(() => {}); }; });
    const log = createRemoteAgentLog();
    await withDevice({ folder, log }, async link => {
      link.send(LIST_REFRESH);
      await asked;
      link.cancel("r1");
      await vcstage.disconnected;
    });
    assert.deepEqual(log.list(), []);
  }));
});

it("list_my_tools with no Project Folder answers no_project_folder", async () => {
  await withDevice({}, async link => assert.equal((await link.call("list_my_tools")).error, "no_project_folder"));
});

it("an answer of VCStage with ok false goes to the Agent unchanged, and the Remote Agent Log marks it as failed", async () => {
  await withProject({}, folder => withFakeVcstage(async vcstage => {
    await vcstage.writeNote(folder);
    const answer = { ok: false, error: "invalid_request", message: "讀不到 tools 資料夾。" };
    vcstage.answerTool = () => answer;
    const log = createRemoteAgentLog();
    await withDevice({ folder, log }, async link => {
      const reply = await link.call("list_my_tools");
      assert.equal(reply.ok, true);
      assert.deepEqual(reply.result, answer);
    });
    assert.equal(log.list()[0]!.state, "error");
    const html = logDetailBlock(log.list()[0]);
    assert.match(html, /失敗/);
    assert.match(html, /讀不到 tools 資料夾。/);
  }));
});

it("the Remote Agent Log page shows the tools that the Agent saw, and which ones do not work", async () => {
  await withProject({}, folder => withFakeVcstage(async vcstage => {
    await vcstage.writeNote(folder);
    vcstage.answerTool = () => LIST;
    const log = createRemoteAgentLog();
    await withDevice({ folder, log }, async link => { await link.call("list_my_tools"); });
    const html = logDetailBlock(log.list()[0]);
    assert.match(html, /查看我的工具/);
    assert.match(html, /登記點心（order_snack）/);
    assert.match(html, /bad_tool（不能用：tools\/bad_tool\.py 第 3 行，少了冒號）/);
    assert.doesNotMatch(html, /路徑/);
  }));
});

it("read_file does not read the note, but reads a similar file", async () => {
  await withProject({ ".vcstage/connection.md": "hi\n" }, async folder => {
    await writeNoteText(folder, JSON.stringify({ port: 51234, code: FAKE_CODE }));
    await withDevice({ folder }, async link => {
      const refused = await link.call("read_file", { path: ".vcstage/connection.key" });
      assert.equal(refused.error, "secret_file");
      assert.ok(!JSON.stringify(refused).includes(FAKE_CODE));
      assert.equal((await link.call("read_file", { path: ".vcstage/connection.md" })).ok, true);
    });
  });
});

it("during Auto Approval, bash and write_file still ask the student when they name the note, but not for a similar file", async () => {
  await withProject({}, async folder => {
    const queue = createApprovalQueue();
    queue.startAutoApproval(undefined);
    await withDevice({ folder, approver: queue }, async link => {
      const asks: Array<[string, Record<string, unknown>]> = [
        ["write_file", { path: ".vcstage/connection.key", content: "x" }],
        ["bash", { command: "cat .vcstage/connection.key" }],
      ];
      for (const [tool, args] of asks) {
        const reply = link.call(tool, args);
        for (let i = 0; i < 400 && !queue.shown(); i++) await new Promise(resolve => setTimeout(resolve, 5));
        const shown = queue.shown();
        assert.equal(shown?.exception, "secret_file", tool);
        queue.decide(shown!.id, "deny");
        assert.equal((await reply).error, "denied", tool);
      }
      assert.equal((await link.call("write_file", { path: ".vcstage/connection.md", content: "x" })).ok, true);
    });
    const similar = await queue.request({ tool: "bash", title: "", body: "", target: "cat .vcstage/connection.md", folder });
    assert.equal(similar, "auto");
    queue.denyAll();
  });
});
