import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { it } from "node:test";
import { APPROVAL_METHOD_LABELS, createRemoteAgentLog } from "../remoteAgentLog";
import { withFakeVcstage } from "./fakeVcstage";
import { fakeApprover, withDevice, withProject } from "./localDevice";

// The Remote Agent Log through the Device link: each Local Tool call is an entry with the reply that the Agent received.

it("records each read call, newest first, with the reply that the Agent received and no approval", async () => {
  await withProject({ "main.py": "print('hi')\n" }, async folder => {
    const log = createRemoteAgentLog();
    await withDevice({ folder, log }, async link => {
      const status = await link.call("local_status", {});
      const listed = await link.call("list_files", {});
      const read = await link.call("read_file", { path: "main.py" });
      const entries = log.list();
      assert.deepEqual(entries.map(entry => [entry.tool, entry.target, entry.state, entry.approval]), [
        ["read_file", "main.py", "done", "none"],
        ["list_files", ".", "done", "none"],
        ["local_status", "", "done", "none"],
      ]);
      assert.deepEqual(entries[0]!.reply, { ok: true, result: read.result });
      assert.deepEqual(entries[1]!.reply, { ok: true, result: listed.result });
      assert.deepEqual(entries[2]!.reply, { ok: true, result: status.result });
      for (const entry of entries) assert.ok(entry.endedAt! >= entry.startedAt);
    });
  });
});

it("records calls that VansPod refused, with the refusal that the Agent received", async () => {
  await withProject({ ".env": "KEY=1\n" }, async folder => {
    const log = createRemoteAgentLog();
    await withDevice({ folder, log }, async link => {
      await link.call("read_file", { path: ".env" });
    });
    await withDevice({ log }, async link => {
      await link.call("list_files", {});
    });
    assert.deepEqual(log.list().map(entry => [entry.tool, entry.target, entry.state, entry.approval, entry.reply?.ok === false && entry.reply.error]), [
      ["list_files", ".", "refused", "refused", "no_project_folder"],
      ["read_file", ".env", "refused", "refused", "secret_file"],
    ]);
    const first = log.list()[0]!.reply;
    assert.match(first && !first.ok ? first.message : "", /專案資料夾/);
  });
});

it("keeps the full path and the 「專案資料夾外」 mark of a call outside the Project Folder, and how it was approved", async () => {
  await withProject({ "outside/notes.txt": "hi\n", "outside/.env": "KEY=1\n", "project/main.py": "" }, async parent => {
    const folder = path.join(parent, "project");
    const outside = await fs.realpath(path.join(parent, "outside"));
    const log = createRemoteAgentLog();
    await withDevice({ folder, log, approver: fakeApprover("approved").approver }, async link => {
      await link.call("read_file", { path: "../outside/notes.txt" });
      await link.call("list_files", { path: "../outside" });
      await link.call("read_file", { path: "../outside/.env" });
      await link.call("read_file", { path: "main.py" });
      await link.call("write_file", { path: "../outside/new.txt", content: "x\n" });
      await link.call("write_file", { path: "main.py", content: "y\n" });
    });
    await withDevice({ folder, log, approver: fakeApprover("denied").approver }, async link => {
      await link.call("read_file", { path: "../outside/notes.txt" });
      await link.call("write_file", { path: "../outside/notes.txt", content: "z\n" });
    });
    assert.deepEqual(log.list().map(entry => [entry.tool, entry.target, entry.outside ?? false, entry.state, entry.approval]), [
      ["write_file", path.join(outside, "notes.txt"), true, "denied", "denied"],
      ["read_file", path.join(outside, "notes.txt"), true, "denied", "denied"],
      ["write_file", "main.py", false, "done", "approved"],
      ["write_file", path.join(outside, "new.txt"), true, "done", "approved"],
      ["read_file", "main.py", false, "done", "none"],
      ["read_file", path.join(outside, ".env"), true, "refused", "refused"],
      ["list_files", outside, true, "done", "approved"],
      ["read_file", path.join(outside, "notes.txt"), true, "done", "approved"],
    ]);
  });
});

it("records how each write was approved, the content written, and the old content of a changed file", async () => {
  await withProject({ "main.py": "a\nb\n" }, async folder => {
    const log = createRemoteAgentLog();
    await withDevice({ folder, log, approver: fakeApprover("approved").approver }, async link => {
      await link.call("write_file", { path: "main.py", content: "a\nc\n" });
      await link.call("write_file", { path: "new.py", content: "x = 1\n" });
    });
    for (const outcome of ["denied", "timeout"] as const) {
      await withDevice({ folder, log, approver: fakeApprover(outcome).approver }, async link => {
        await link.call("write_file", { path: "main.py", content: "z\n" });
      });
    }
    await withDevice({ folder, log, approver: fakeApprover("access_off").approver }, async link => {
      await link.call("write_file", { path: "main.py", content: "z\n" });
    });
    await withDevice({ folder, log, approver: fakeApprover("cancelled").approver }, async link => {
      await link.call("write_file", { path: "main.py", content: "z\n" });
    });
    const entries = log.list();
    assert.deepEqual(entries.map(entry => [entry.target, entry.state, entry.approval]), [
      ["main.py", "refused", "cancelled"],
      ["main.py", "refused", "refused"],
      ["main.py", "denied", "timeout"],
      ["main.py", "denied", "denied"],
      ["new.py", "done", "approved"],
      ["main.py", "done", "approved"],
    ]);
    assert.equal(APPROVAL_METHOD_LABELS.cancelled, "Agent 取消了");
    assert.deepEqual(entries[5]!.written, { content: "a\nc\n", before: "a\nb\n", created: false });
    assert.deepEqual(entries[4]!.written, { content: "x = 1\n", created: true });
    assert.deepEqual(entries[4]!.reply, { ok: true, result: { path: "new.py", created: true } });
  });
});

it("keeps no content of a Secret File, whatever the student decides; a normal file keeps its content", async () => {
  await withProject({ ".env": "KEY=old-secret\n", "main.py": "a\n" }, async folder => {
    const log = createRemoteAgentLog();
    for (const outcome of ["approved", "denied"] as const) {
      await withDevice({ folder, log, approver: fakeApprover(outcome).approver }, async link => {
        await link.call("write_file", { path: ".env", content: "KEY=new-secret\n" });
        await link.call("write_file", { path: "main.py", content: "b\n" });
      });
    }
    const entries = log.list();
    assert.deepEqual(entries.map(entry => [entry.target, entry.state, entry.secret, entry.written !== undefined]), [
      ["main.py", "denied", undefined, true],
      [".env", "denied", true, false],
      ["main.py", "done", undefined, true],
      [".env", "done", true, false],
    ]);
    assert.doesNotMatch(JSON.stringify(entries), /old-secret|new-secret/);
  });
});

it("records each other call that has the list_refresh mark, also use_my_tool", async () => {
  await withProject({ "main.py": "x\n" }, folder => withFakeVcstage(async vcstage => {
    await vcstage.writeNote(folder);
    vcstage.answerCheck = () => ({ ok: true, tool_name: "order_snack", title: "登記點心", values: [] });
    vcstage.answerTool = () => ({ ok: true, tool_name: "order_snack", result: "好了" });
    const log = createRemoteAgentLog();
    await withDevice({ folder, log, approver: fakeApprover("approved").approver }, async link => {
      for (const [tool, args] of [["use_my_tool", { tool_name: "order_snack", values: {} }], ["read_file", { path: "main.py" }], ["no_such_tool", {}]] as const) {
        link.send({ type: "call", id: tool, tool, arguments: args, list_refresh: true });
        assert.equal((await link.next()).id, tool);
      }
    });
    assert.deepEqual(log.list().map(entry => [entry.tool, entry.state, entry.approval]), [
      ["no_such_tool", "refused", "refused"],
      ["read_file", "done", "none"],
      ["use_my_tool", "done", "approved"],
    ]);
  }));
});

it("keeps at most 200 entries and counts the dropped ones", async () => {
  await withProject({}, async folder => {
    const log = createRemoteAgentLog();
    await withDevice({ folder, log }, async link => {
      for (let i = 0; i < 203; i++) await link.call("list_files", {});
    });
    assert.equal(log.list().length, 200);
    assert.equal(log.dropped(), 3);
  });
});
