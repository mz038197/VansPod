import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { it } from "node:test";
import { findGitBash, type LocalSystem } from "../localTools";
import { createRemoteAgentLog } from "../remoteAgentLog";
import { fakeApprover, SYSTEM, withDevice, withProject } from "./localDevice";

// bash runs real short commands in the real Git Bash, through the fake relay.
const REAL: LocalSystem = { ...SYSTEM, gitBash: findGitBash };

it("bash runs a command in Git Bash from the Project Folder after approval, and answers the exit code, standard output, and standard error", async () => {
  await withProject({ "hello.txt": "你好\n" }, async folder => {
    const student = fakeApprover("approved");
    await withDevice({ folder, system: REAL, approver: student.approver }, async link => {
      const command = "cat hello.txt; echo oops >&2; exit 3";
      const reply = await link.call("bash", { command });
      assert.equal(reply.ok, true, JSON.stringify(reply));
      assert.deepEqual(reply.result, { exit_code: 3, stdout: "你好\n", stderr: "oops\n" });
      assert.equal(student.shown.length, 1);
      assert.equal(student.shown[0]!.tool, "bash");
      assert.equal(student.shown[0]!.body, command);
      assert.equal(student.shown[0]!.folder, folder);
      const pwd = await link.call("bash", { command: "pwd -W" });
      // realpath.native expands 8.3 short names (CI temp folders use RUNNER~1).
      const shown = String((pwd.result as { stdout: string }).stdout).trim();
      assert.equal(realpathSync.native(path.resolve(shown)), realpathSync.native(folder));
    });
  });
});

it("bash runs nothing when the student denies or the approval times out, and says that it did not run", async () => {
  for (const [outcome, error] of [["denied", "denied"], ["timeout", "approval_timeout"]] as const) {
    await withProject({}, async folder => {
      const log = createRemoteAgentLog();
      await withDevice({ folder, system: REAL, approver: fakeApprover(outcome).approver, log }, async link => {
        const reply = await link.call("bash", { command: "echo ran > ran.txt" });
        assert.equal(reply.ok, false);
        assert.equal(reply.error, error);
        assert.match(String(reply.message), /沒有執行/);
      });
      assert.deepEqual(await fs.readdir(folder), []);
      assert.deepEqual(log.list().map(entry => [entry.target, entry.state, entry.approval, entry.reply?.ok]), [["echo ran > ran.txt", "denied", outcome, false]]);
    });
  }
});

it("bash checks the command, Git Bash, and the Project Folder before it asks the student", async () => {
  await withProject({}, async folder => {
    const student = fakeApprover("approved");
    await withDevice({ folder, system: REAL, approver: student.approver }, async link => {
      assert.equal((await link.call("bash", {})).error, "invalid_arguments");
      assert.equal((await link.call("bash", { command: "  " })).error, "invalid_arguments");
    });
    await withDevice({ folder, system: { ...SYSTEM, gitBash: async () => undefined }, approver: student.approver }, async link => {
      const reply = await link.call("bash", { command: "ls" });
      assert.equal(reply.error, "failed");
      assert.match(String(reply.message), /Git Bash/);
    });
    assert.equal(student.shown.length, 0);
  });
  await withDevice({ system: REAL, approver: fakeApprover("approved").approver }, async link => {
    assert.equal((await link.call("bash", { command: "ls" })).error, "no_project_folder");
  });
});

it("bash stops a command that runs past the time limit, and the answer says so with the output so far", async () => {
  await withProject({}, async folder => {
    const log = createRemoteAgentLog({ bashTimeoutMs: 1_500 });
    await withDevice({ folder, system: REAL, approver: fakeApprover("approved").approver, log }, async link => {
      const started = Date.now();
      const reply = await link.call("bash", { command: "echo before; sleep 30; echo after" });
      assert.ok(Date.now() - started < 10_000);
      assert.equal(reply.ok, true);
      const result = reply.result as Record<string, unknown>;
      assert.equal(result.timed_out, true);
      assert.equal(result.exit_code, null);
      assert.equal(result.stdout, "before\n");
      assert.match(String(result.note), /停止/);
      assert.equal(log.list()[0]!.state, "timed_out");
      assert.deepEqual(log.list()[0]!.reply, reply.ok ? { ok: true, result } : undefined);
    });
  });
});

it("bash cuts output longer than about 30,000 characters, keeps the start and the end, and marks the cut", async () => {
  await withProject({}, async folder => {
    const log = createRemoteAgentLog();
    await withDevice({ folder, system: REAL, approver: fakeApprover("approved").approver, log }, async link => {
      const reply = await link.call("bash", { command: "echo FIRST; for i in $(seq 1 20000); do echo line-$i; done; echo LAST; echo problem >&2" });
      const result = reply.result as Record<string, unknown>;
      const stdout = String(result.stdout);
      assert.equal(result.truncated, true);
      assert.ok(stdout.length + String(result.stderr).length <= 30_200, String(stdout.length));
      assert.ok(stdout.startsWith("FIRST\n"));
      assert.ok(stdout.endsWith("LAST\n"));
      assert.match(stdout, /省略/);
      assert.equal(result.stderr, "problem\n");
      assert.match(String(result.note), /太長/);
      // The log keeps the output cut the same way as the Agent received it.
      assert.deepEqual(log.list()[0]!.reply, { ok: true, result });
      const short = await link.call("bash", { command: "echo ok" });
      assert.equal((short.result as Record<string, unknown>).truncated, undefined);
    });
  });
});

it("the Remote Agent Log keeps each command with its output, exit code and time, and stop ends a running command", async () => {
  await withProject({}, async folder => {
    const log = createRemoteAgentLog();
    await withDevice({ folder, system: REAL, approver: fakeApprover("approved").approver, log }, async link => {
      const failed = await link.call("bash", { command: "echo out; echo bad >&2; exit 2" });
      const long = link.call("bash", { command: "echo started; sleep 2; echo late > late.txt" });
      for (let i = 0; i < 400 && (log.list().length < 2 || log.list()[0]?.approval !== "approved"); i++) await new Promise(resolve => setTimeout(resolve, 5));
      const running = log.list()[0]!;
      assert.equal(running.state, "running");
      assert.equal(running.target, "echo started; sleep 2; echo late > late.txt");
      assert.equal(running.approval, "approved");
      assert.equal(running.reply, undefined);
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(log.stop(running.id), true);
      const reply = await long;
      const result = reply.result as Record<string, unknown>;
      assert.equal(result.stopped, true);
      assert.match(String(result.note), /停止/);
      assert.equal(log.stop(running.id), false);
      // Everything that the command started is gone, so the rest never runs.
      await new Promise(resolve => setTimeout(resolve, 2_500));
      assert.deepEqual(await fs.readdir(folder), []);
      assert.deepEqual(log.list().map(entry => [entry.target, entry.state, entry.exitCode]), [
        ["echo started; sleep 2; echo late > late.txt", "stopped", undefined],
        ["echo out; echo bad >&2; exit 2", "error", 2],
      ]);
      const ended = log.list()[1]!;
      assert.deepEqual(ended.reply, { ok: true, result: failed.result });
      assert.deepEqual(failed.result, { exit_code: 2, stdout: "out\n", stderr: "bad\n" });
      assert.ok(ended.endedAt! >= ended.startedAt);
    });
  });
});

it("the Remote Agent Log keeps no output of a command that touches a Secret File, and the Agent still receives it", async () => {
  const KEY = "-----BEGIN PRIVATE KEY-----\nmy-secret\n-----END PRIVATE KEY-----\n";
  await withProject({ ".env": "my-secret\n", "deploy.txt": KEY, "notes.txt": "a note\n" }, async folder => {
    const log = createRemoteAgentLog();
    await withDevice({ folder, system: REAL, approver: fakeApprover("approved").approver, log }, async link => {
      const named = await link.call("bash", { command: "cat .env; cat .env >&2; exit 3" });
      assert.deepEqual(named.result, { exit_code: 3, stdout: "my-secret\n", stderr: "my-secret\n" });
      const key = await link.call("bash", { command: "cat deploy.txt" });
      assert.deepEqual(key.result, { exit_code: 0, stdout: KEY, stderr: "" });
      await link.call("bash", { command: "cat notes.txt" });
      // The cut takes away the first line of the key, and the end of the key stays in the output.
      const long = await link.call("bash", { command: "seq 1 20000; cat deploy.txt; seq 1 1000" });
      assert.match(String((long.result as Record<string, unknown>).stdout), /my-secret/);
      const entry = log.list()[0]!;
      assert.equal(entry.secret, true);
      assert.doesNotMatch(JSON.stringify(entry), /my-secret/);
    });
    assert.doesNotMatch(JSON.stringify(log.list()), /my-secret/);
    assert.deepEqual(log.list().slice(1).map(entry => [entry.target, entry.state, entry.exitCode, entry.secret, entry.reply]), [
      ["cat notes.txt", "done", 0, undefined, { ok: true, result: { exit_code: 0, stdout: "a note\n", stderr: "" } }],
      ["cat deploy.txt", "done", 0, true, { ok: true, result: { exit_code: 0 } }],
      ["cat .env; cat .env >&2; exit 3", "error", 3, true, { ok: true, result: { exit_code: 3 } }],
    ]);
  });
});

it("stop works as soon as the log shows the command as running, before Git Bash starts", async () => {
  await withProject({}, async folder => {
    const log = createRemoteAgentLog();
    await withDevice({ folder, system: REAL, approver: fakeApprover("approved").approver, log }, async link => {
      const call = link.call("bash", { command: "echo ran > ran.txt" });
      for (let i = 0; i < 400 && log.list()[0]?.approval !== "approved"; i++) await new Promise(resolve => setTimeout(resolve, 1));
      const running = log.list()[0]!;
      assert.equal(running.state, "running");
      assert.equal(log.stop(running.id), true, "the 停止 button on the page works at once");
      const result = (await call).result as Record<string, unknown>;
      assert.equal(result.stopped, true);
      assert.match(String(result.note), /停止/);
      assert.equal(log.list()[0]!.state, "stopped");
      assert.deepEqual(await fs.readdir(folder), [], "the command never ran");
    });
  });
});

it("the relay can cancel a running command", async () => {
  await withProject({}, async folder => {
    const log = createRemoteAgentLog();
    await withDevice({ folder, system: REAL, approver: fakeApprover("approved").approver, log }, async link => {
      // The Device does not answer a cancelled call, so nothing waits for the reply.
      void link.call("bash", { command: "sleep 30" }, "c1", 60_000).catch(() => undefined);
      for (let i = 0; i < 400 && log.list()[0]?.approval !== "approved"; i++) await new Promise(resolve => setTimeout(resolve, 5));
      await new Promise(resolve => setTimeout(resolve, 300));
      link.cancel("c1");
      for (let i = 0; i < 1000 && log.list()[0]?.state === "running"; i++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(log.list()[0]!.state, "stopped");
    });
  });
});
