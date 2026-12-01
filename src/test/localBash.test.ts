import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { it } from "node:test";
import { createCommandLog } from "../localCommands";
import { findGitBash, type LocalSystem } from "../localTools";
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
      const commands = createCommandLog();
      await withDevice({ folder, system: REAL, approver: fakeApprover(outcome).approver, commands }, async link => {
        const reply = await link.call("bash", { command: "echo ran > ran.txt" });
        assert.equal(reply.ok, false);
        assert.equal(reply.error, error);
        assert.match(String(reply.message), /沒有執行/);
      });
      assert.deepEqual(await fs.readdir(folder), []);
      assert.deepEqual(commands.list(), []);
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
    const commands = createCommandLog({ timeoutMs: 1_500 });
    await withDevice({ folder, system: REAL, approver: fakeApprover("approved").approver, commands }, async link => {
      const started = Date.now();
      const reply = await link.call("bash", { command: "echo before; sleep 30; echo after" });
      assert.ok(Date.now() - started < 10_000);
      assert.equal(reply.ok, true);
      const result = reply.result as Record<string, unknown>;
      assert.equal(result.timed_out, true);
      assert.equal(result.exit_code, null);
      assert.equal(result.stdout, "before\n");
      assert.match(String(result.note), /停止/);
      assert.equal(commands.list()[0]!.state, "timed_out");
    });
  });
});

it("bash cuts output longer than about 30,000 characters, keeps the start and the end, and marks the cut", async () => {
  await withProject({}, async folder => {
    await withDevice({ folder, system: REAL, approver: fakeApprover("approved").approver }, async link => {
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
      const short = await link.call("bash", { command: "echo ok" });
      assert.equal((short.result as Record<string, unknown>).truncated, undefined);
    });
  });
});

it("the Command Log lists each command that ran, and stop ends a running command", async () => {
  await withProject({}, async folder => {
    const commands = createCommandLog();
    await withDevice({ folder, system: REAL, approver: fakeApprover("approved").approver, commands }, async link => {
      await link.call("bash", { command: "exit 2" });
      const long = link.call("bash", { command: "echo started; sleep 2; echo late > late.txt" });
      for (let i = 0; i < 400 && commands.list()[0]?.state !== "running"; i++) await new Promise(resolve => setTimeout(resolve, 5));
      const running = commands.list()[0]!;
      assert.equal(running.command, "echo started; sleep 2; echo late > late.txt");
      assert.equal(running.folder, folder);
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(commands.stop(running.id), true);
      const reply = await long;
      const result = reply.result as Record<string, unknown>;
      assert.equal(result.stopped, true);
      assert.match(String(result.note), /停止/);
      assert.equal(commands.stop(running.id), false);
      // Everything that the command started is gone, so the rest never runs.
      await new Promise(resolve => setTimeout(resolve, 2_500));
      assert.deepEqual(await fs.readdir(folder), []);
      assert.deepEqual(commands.list().map(record => [record.command, record.state, record.exitCode]), [
        ["echo started; sleep 2; echo late > late.txt", "stopped", undefined],
        ["exit 2", "exited", 2],
      ]);
    });
  });
});

it("the relay can cancel a running command", async () => {
  await withProject({}, async folder => {
    const commands = createCommandLog();
    await withDevice({ folder, system: REAL, approver: fakeApprover("approved").approver, commands }, async link => {
      // The Device does not answer a cancelled call, so nothing waits for the reply.
      void link.call("bash", { command: "sleep 30" }, "c1", 60_000).catch(() => undefined);
      for (let i = 0; i < 400 && commands.list()[0]?.state !== "running"; i++) await new Promise(resolve => setTimeout(resolve, 5));
      link.cancel("c1");
      for (let i = 0; i < 1000 && commands.list()[0]?.state === "running"; i++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(commands.list()[0]!.state, "stopped");
    });
  });
});
