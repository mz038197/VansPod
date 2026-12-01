import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { it } from "node:test";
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
      assert.equal(path.resolve(String((pwd.result as { stdout: string }).stdout).trim()), path.resolve(await fs.realpath(folder)));
    });
  });
});
