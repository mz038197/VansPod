import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { createDeviceConnection } from "../deviceConnection";
import { createLocalTools, type LocalSystem } from "../localTools";
import { withFakeRelay, type RelayConnection } from "./fakeRelay";

const SYSTEM: LocalSystem = {
  os: () => "Windows 11 (10.0.26300, x64)",
  gitBash: async () => "C:\\Program Files\\Git\\bin\\bash.exe",
  python: async () => "Python 3.12.7",
};

// Connects a Device that answers with the real Local Tools, then hands over the relay side.
async function withDevice(options: { folder?: string; system?: LocalSystem }, run: (link: RelayConnection) => Promise<void>) {
  await withFakeRelay(async relay => {
    const connection = createDeviceConnection({
      url: relay.url,
      device: "ALICE-LAPTOP",
      handle: createLocalTools({ projectFolder: () => options.folder, system: options.system ?? SYSTEM }),
      retry: { firstMs: 20, maxMs: 80 },
    });
    connection.start("vcr_sk_student");
    const link = await relay.nextConnection();
    await link.accept();
    try { await run(link); } finally { connection.stop(); }
  });
}

it("local_status tells the computer, Git Bash, the Project Folder with its top-level entries, and Python", async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "vanspod-status-"));
  await fs.mkdir(path.join(folder, "src"));
  await fs.writeFile(path.join(folder, "main.py"), "print('hi')\n");
  await fs.writeFile(path.join(folder, "README.md"), "# Demo\n");
  try {
    await withDevice({ folder }, async link => {
      assert.deepEqual(await link.call("local_status", {}, "s1"), {
        type: "result",
        id: "s1",
        ok: true,
        result: {
          os: "Windows 11 (10.0.26300, x64)",
          shell: { name: "Git Bash", available: true, path: "C:\\Program Files\\Git\\bin\\bash.exe" },
          project_folder: folder,
          entries: [
            { name: "src", type: "folder" },
            { name: "main.py", type: "file" },
            { name: "README.md", type: "file" },
          ],
          python: "Python 3.12.7",
        },
      });
    });
  } finally { await fs.rm(folder, { recursive: true, force: true }); }
});

it("local_status says when no Project Folder is chosen, Git Bash is missing, or Python is missing", async () => {
  const system: LocalSystem = { os: SYSTEM.os, gitBash: async () => undefined, python: async () => undefined };
  await withDevice({ system }, async link => {
    const reply = await link.call("local_status");
    assert.equal(reply.ok, true);
    const result = reply.result as Record<string, unknown>;
    assert.deepEqual(result.shell, { name: "Git Bash", available: false });
    assert.equal(result.project_folder, null);
    assert.equal(result.entries, undefined);
    assert.match(String(result.project_folder_note), /VansPod.*專案資料夾/);
    assert.equal(result.python, null);
  });
});

it("local_status cuts a long top-level list and says so", async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "vanspod-status-"));
  for (let i = 0; i < 205; i++) await fs.writeFile(path.join(folder, `f${String(i).padStart(3, "0")}.txt`), "");
  try {
    await withDevice({ folder }, async link => {
      const result = (await link.call("local_status")).result as { entries: unknown[]; entries_truncated?: boolean };
      assert.equal(result.entries.length, 200);
      assert.equal(result.entries_truncated, true);
    });
  } finally { await fs.rm(folder, { recursive: true, force: true }); }
});

it("a tool the Device does not know is answered with unknown_tool", async () => {
  await withDevice({}, async link => {
    const reply = await link.call("format_disk", { drive: "C:" });
    assert.equal(reply.ok, false);
    assert.equal(reply.error, "unknown_tool");
    assert.match(String(reply.message), /format_disk/);
  });
});

async function withProject(files: Record<string, string>, run: (folder: string) => Promise<void>) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "vanspod-project-"));
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(folder, name)), { recursive: true });
    await fs.writeFile(path.join(folder, name), content);
  }
  try { await run(folder); } finally { await fs.rm(folder, { recursive: true, force: true }); }
}

it("list_files lists a folder inside the Project Folder, folders first", async () => {
  await withProject({ "main.py": "print('hi')\n", "src/app.py": "", "src/lib/util.py": "", "src/b.txt": "" }, async folder => {
    await withDevice({ folder }, async link => {
      assert.deepEqual(await link.call("list_files", { path: "src" }, "l1"), {
        type: "result",
        id: "l1",
        ok: true,
        result: {
          path: "src",
          entries: [
            { name: "lib", type: "folder" },
            { name: "app.py", type: "file" },
            { name: "b.txt", type: "file" },
          ],
        },
      });
      const top = (await link.call("list_files", {})).result as { path: string; entries: unknown[] };
      assert.equal(top.path, ".");
      assert.deepEqual(top.entries, [{ name: "src", type: "folder" }, { name: "main.py", type: "file" }]);
    });
  });
});

it("read_file returns a text file's content", async () => {
  await withProject({ "src/main.py": "print('你好')\n" }, async folder => {
    await withDevice({ folder }, async link => {
      assert.deepEqual(await link.call("read_file", { path: "src/main.py" }, "r1"), {
        type: "result",
        id: "r1",
        ok: true,
        result: { path: "src/main.py", content: "print('你好')\n", truncated: false },
      });
    });
  });
});

it("read_file cuts a long file at 30,000 characters and says so", async () => {
  await withProject({ "big.txt": "字".repeat(30_000) + "END" }, async folder => {
    await withDevice({ folder }, async link => {
      const result = (await link.call("read_file", { path: "big.txt" })).result as Record<string, unknown>;
      assert.equal(result.content, "字".repeat(30_000));
      assert.equal(result.truncated, true);
      assert.match(String(result.note), /30,000/);
    });
  });
});
