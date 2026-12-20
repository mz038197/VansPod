import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { autoApprovalException, createApprovalQueue, type ApprovalOutcome } from "../localToolApproval";
import type { LocalSystem } from "../localTools";
import { createRemoteAgentLog } from "../remoteAgentLog";
import { fakeApprover, gitBashPath, SYSTEM, withDevice, withHome, withProject } from "./localDevice";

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

it("read_file reads a file outside the Project Folder in the four path forms after the student approves, and replies with the full path", async () => {
  await withHome({ "Downloads/data.csv": "a,b\n1,2\n" }, async home => {
    await withProject({ "main.py": "" }, async folder => {
      const full = await fs.realpath(path.join(home, "Downloads", "data.csv"));
      const student = fakeApprover("approved");
      await withDevice({ folder, approver: student.approver }, async link => {
        for (const form of [full, full.replace(/\\/g, "/"), gitBashPath(full), "~/Downloads/data.csv"]) {
          assert.deepEqual((await link.call("read_file", { path: form })).result, { path: full, content: "a,b\n1,2\n", truncated: false }, form);
        }
      });
      assert.equal(student.shown.length, 4);
      for (const request of student.shown) {
        assert.equal(request.tool, "read_file");
        assert.equal(request.outside, true);
        assert.equal(request.target, full);
        assert.equal(request.folder, folder);
        assert.ok(request.title.includes(full), request.title);
      }
    });
  });
});

it("list_files lists a folder outside the Project Folder after the student approves, and replies with the full path", async () => {
  await withHome({ "Downloads/data.csv": "", "Downloads/old/a.txt": "" }, async home => {
    await withProject({ "main.py": "" }, async folder => {
      const full = await fs.realpath(path.join(home, "Downloads"));
      const student = fakeApprover("approved");
      await withDevice({ folder, approver: student.approver }, async link => {
        for (const form of ["~/Downloads", "~\\Downloads", full]) {
          assert.deepEqual((await link.call("list_files", { path: form })).result, {
            path: full,
            entries: [{ name: "old", type: "folder" }, { name: "data.csv", type: "file" }],
          }, form);
        }
      });
      assert.deepEqual(student.shown.map(request => [request.tool, request.outside, request.target]), [
        ["list_files", true, full], ["list_files", true, full], ["list_files", true, full],
      ]);
    });
  });
});

it("a read through .., a link, or a path that leads out is outside the Project Folder; a full path into the Project Folder is inside", async () => {
  await withProject({ "outside/notes.txt": "private\n", "project/main.py": "hi\n" }, async parent => {
    const folder = path.join(parent, "project");
    // A junction needs no Windows privilege, unlike a symbolic link.
    await fs.symlink(path.join(parent, "outside"), path.join(folder, "door"), "junction");
    const notes = await fs.realpath(path.join(parent, "outside", "notes.txt"));
    const student = fakeApprover("approved");
    await withDevice({ folder, approver: student.approver }, async link => {
      for (const target of ["../outside/notes.txt", "door/notes.txt", "src/../../outside/notes.txt"]) {
        assert.deepEqual((await link.call("read_file", { path: target })).result, { path: notes, content: "private\n", truncated: false }, target);
      }
      assert.equal(student.shown.length, 3);
      assert.equal((await link.call("list_files", { path: "door" })).ok, true);
      assert.equal(student.shown.length, 4);
      for (const target of [path.join(folder, "main.py"), gitBashPath(path.join(folder, "main.py"))]) {
        assert.deepEqual((await link.call("read_file", { path: target })).result, { path: "main.py", content: "hi\n", truncated: false }, target);
      }
      assert.equal(student.shown.length, 4, "a read inside the Project Folder needs no approval");
    });
  });
});

it("a read outside the Project Folder reads nothing when the student denies or the approval times out", async () => {
  const cases: Array<[ApprovalOutcome, string, RegExp]> = [["denied", "denied", /拒絕/], ["timeout", "approval_timeout", /2 分鐘/]];
  await withProject({ "outside/notes.txt": "private\n", "project/main.py": "" }, async parent => {
    const folder = path.join(parent, "project");
    for (const [outcome, error, why] of cases) {
      await withDevice({ folder, approver: fakeApprover(outcome).approver }, async link => {
        for (const [tool, target] of [["read_file", "../outside/notes.txt"], ["list_files", "../outside"]] as const) {
          const reply = await link.call(tool, { path: target });
          assert.equal(reply.ok, false, `${outcome} ${tool}`);
          assert.equal(reply.error, error, `${outcome} ${tool}`);
          assert.match(String(reply.message), why, `${outcome} ${tool}`);
          assert.doesNotMatch(JSON.stringify(reply), /private|"notes\.txt"/, `${outcome} ${tool}`);
        }
      });
    }
  });
});

it("list_files and read_file outside the Project Folder ask the student before they say anything about the path", async () => {
  await withProject({ "outside/notes.txt": "private\n", "outside/sub/a.txt": "", "project/main.py": "" }, async parent => {
    const folder = path.join(parent, "project");
    const outside = await fs.realpath(path.join(parent, "outside"));
    const probes: Array<["list_files" | "read_file", string, string, string]> = [
      ["read_file", "../outside/missing.txt", path.join(outside, "missing.txt"), "not_found"],
      ["read_file", "../outside/sub", path.join(outside, "sub"), "invalid_arguments"],
      ["read_file", "../outside/gone/x.txt", path.join(outside, "gone", "x.txt"), "not_found"],
      ["list_files", "../outside/missing", path.join(outside, "missing"), "not_found"],
      ["list_files", "../outside/notes.txt", path.join(outside, "notes.txt"), "invalid_arguments"],
    ];
    const denied = fakeApprover("denied");
    await withDevice({ folder, approver: denied.approver }, async link => {
      for (const [tool, target] of probes) {
        const reply = await link.call(tool, { path: target });
        assert.equal(reply.error, "denied", `${tool} ${target}`);
        assert.doesNotMatch(String(reply.message), /沒有「|是檔案|是資料夾/, `${tool} ${target}`);
      }
    });
    assert.deepEqual(denied.shown.map(request => [request.tool, request.target]), probes.map(([tool, , full]) => [tool, full]));
    const log = createRemoteAgentLog();
    await withDevice({ folder, approver: fakeApprover("approved").approver, log }, async link => {
      for (const [tool, target, , error] of probes) assert.equal((await link.call(tool, { path: target })).error, error, `${tool} ${target}`);
    });
    assert.deepEqual(log.list().reverse().map(entry => [entry.tool, entry.target, entry.outside]), probes.map(([tool, , full]) => [tool, full, true]));
  });
});

it("during Auto Approval, VansPod approves a read outside the Project Folder", async () => {
  await withProject({ "outside/notes.txt": "private\n", "project/main.py": "" }, async parent => {
    const queue = createApprovalQueue();
    queue.startAutoApproval(undefined);
    await withDevice({ folder: path.join(parent, "project"), approver: queue }, async link => {
      assert.equal(((await link.call("read_file", { path: "../outside/notes.txt" })).result as { content: string }).content, "private\n");
      assert.equal((await link.call("list_files", { path: "../outside" })).ok, true);
    });
    queue.denyAll();
  });
});

it("read_file refuses a Secret File outside the Project Folder without asking the student", async () => {
  await withProject({ "outside/.env": "API_KEY=abc\n", "project/main.py": "" }, async parent => {
    const student = fakeApprover("approved");
    await withDevice({ folder: path.join(parent, "project"), approver: student.approver }, async link => {
      const reply = await link.call("read_file", { path: "../outside/.env" });
      assert.equal(reply.error, "secret_file");
      assert.doesNotMatch(JSON.stringify(reply), /API_KEY/);
    });
    assert.equal(student.shown.length, 0);
  });
});

it("read_file refuses secret files and says that it is a secret file", async () => {
  const secrets = [".env", ".env.local", "config/.dev.vars", "cert.pem", "server.KEY", ".ssh/id_rsa", "id_ed25519", "deploy-key.txt"];
  const files = Object.fromEntries(secrets.map(name => [name, "API_KEY=abc\n"]));
  files["deploy-key.txt"] = "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n";
  files["id_rsa.pub"] = "ssh-rsa AAAA student@laptop\n";
  await withProject(files, async folder => {
    await withDevice({ folder }, async link => {
      for (const name of secrets) {
        const reply = await link.call("read_file", { path: name });
        assert.equal(reply.ok, false, name);
        assert.equal(reply.error, "secret_file", name);
        assert.match(String(reply.message), /機密檔案/, name);
        assert.doesNotMatch(JSON.stringify(reply), /API_KEY|BEGIN/, name);
      }
      assert.equal((await link.call("read_file", { path: "id_rsa.pub" })).ok, true);
    });
  });
});

// The Secret Files of ADR 0016 in the folders that are wholly secret, and .git-credentials, from the home folder.
const SECRET_LOCATIONS = [
  ".ssh/config",
  ".ssh/known_hosts",
  ".git-credentials",
  "AppData/Roaming/GitHub CLI/hosts.yml",
  ".config/gh/hosts.yml",
  "AppData/Local/Google/Chrome/User Data/Default/Login Data",
  "AppData/Local/Microsoft/Edge/User Data/Default/Cookies",
  ".vanspod/connection.json",
  "AppData/Local/VansPod/runtime/instance.json",
];

it("read_file refuses every file in a folder that is wholly secret and .git-credentials, in any path form, without asking the student", async () => {
  await withHome(Object.fromEntries(SECRET_LOCATIONS.map(name => [name, "TOKEN=gho_abc\n"])), async home => {
    await withProject({ "main.py": "" }, async folder => {
      const student = fakeApprover("approved");
      await withDevice({ folder, approver: student.approver }, async link => {
        for (const name of SECRET_LOCATIONS) {
          const full = path.join(home, name);
          for (const form of [full, full.replace(/\\/g, "/"), gitBashPath(full), `~/${name}`]) {
            const reply = await link.call("read_file", { path: form });
            assert.equal(reply.error, "secret_file", form);
            assert.match(String(reply.message), /機密檔案/, form);
            assert.doesNotMatch(JSON.stringify(reply), /gho_abc/, form);
          }
        }
      });
      assert.equal(student.shown.length, 0);
    });
  });
});

it("the folders that are wholly secret follow GH_CONFIG_DIR and LOCALAPPDATA", async () => {
  await withHome({ "tools/gh-settings/hosts.yml": "oauth_token: gho_abc\n", "LocalData/VansPod/runtime/instance.json": "gho_abc", "LocalData/notes.txt": "hi\n" }, async home => {
    process.env.GH_CONFIG_DIR = path.join(home, "tools", "gh-settings");
    process.env.LOCALAPPDATA = path.join(home, "LocalData");
    await withProject({ "main.py": "" }, async folder => {
      await withDevice({ folder, approver: fakeApprover("approved").approver }, async link => {
        assert.equal((await link.call("read_file", { path: "~/tools/gh-settings/hosts.yml" })).error, "secret_file");
        assert.equal((await link.call("list_files", { path: "~/tools/gh-settings" })).error, "secret_file");
        assert.equal((await link.call("read_file", { path: "~/LocalData/VansPod/runtime/instance.json" })).error, "secret_file");
        assert.equal((await link.call("read_file", { path: "~/LocalData/notes.txt" })).ok, true);
      });
    });
  });
});

it("a folder with the name of a wholly secret folder is a normal folder when it is not in the home or app-data folders", async () => {
  await withHome({ "notes.txt": "" }, async () => {
    const names = [".ssh/config", ".vanspod/connection.json", "GitHub CLI/hosts.yml", ".config/gh/hosts.yml", "Google/Chrome/User Data/Default/Bookmarks", "AppData/Local/VansPod/notes.txt"];
    await withProject(Object.fromEntries(names.map(name => [`project/${name}`, "hello\n"]).concat(names.map(name => [`other/${name}`, "hello\n"]))), async parent => {
      const student = fakeApprover("approved");
      await withDevice({ folder: path.join(parent, "project"), approver: student.approver }, async link => {
        for (const name of names) {
          for (const form of [name, `../other/${name}`, path.join(parent, "other", name)]) {
            assert.equal((await link.call("read_file", { path: form })).ok, true, form);
            assert.equal((await link.call("list_files", { path: path.dirname(form) })).ok, true, form);
          }
        }
      });
    });
  });
});

it("list_files refuses a folder that is wholly secret and every folder in it, without asking the student", async () => {
  await withHome(Object.fromEntries(SECRET_LOCATIONS.map(name => [name, "TOKEN=gho_abc\n"])), async home => {
    await withProject({ "main.py": "" }, async folder => {
      const student = fakeApprover("approved");
      await withDevice({ folder, approver: student.approver }, async link => {
        const folders = [...new Set(SECRET_LOCATIONS.flatMap(name => {
          const parts = path.dirname(name).split("/");
          return parts.map((_, at) => parts.slice(0, at + 1).join("/"));
        }))].filter(name => ![".", "AppData", "AppData/Roaming", "AppData/Local", ".config", "AppData/Local/Google", "AppData/Local/Microsoft", "AppData/Local/Google/Chrome", "AppData/Local/Microsoft/Edge"].includes(name));
        assert.ok(folders.includes(".ssh") && folders.includes("AppData/Local/Google/Chrome/User Data/Default"));
        for (const name of folders) {
          for (const form of [`~/${name}`, gitBashPath(path.join(home, name))]) {
            const reply = await link.call("list_files", { path: form });
            assert.equal(reply.error, "secret_file", form);
            assert.match(String(reply.message), /機密/, form);
            assert.doesNotMatch(JSON.stringify(reply), /known_hosts|hosts\.yml|Login Data|Cookies|connection\.json|instance\.json/, form);
          }
        }
      });
      assert.equal(student.shown.length, 0);
    });
  });
});

it("list_files on a normal folder still shows the names of the Secret Files and of the folders that are wholly secret in it", async () => {
  await withHome({ ".ssh/config": "", ".git-credentials": "", "notes.txt": "" }, async () => {
    await withProject({ ".env": "API_KEY=abc\n", "main.py": "", "config/.dev.vars": "" }, async folder => {
      await withDevice({ folder, approver: fakeApprover("approved").approver }, async link => {
        assert.deepEqual((await link.call("list_files", { path: "." })).result, {
          path: ".",
          entries: [{ name: "config", type: "folder" }, { name: ".env", type: "file" }, { name: "main.py", type: "file" }],
        });
        assert.deepEqual(((await link.call("list_files", { path: "~" })).result as { entries: unknown }).entries, [
          { name: ".ssh", type: "folder" }, { name: ".git-credentials", type: "file" }, { name: "notes.txt", type: "file" },
        ]);
      });
    });
  });
});

it("with no Project Folder chosen, every Local Tool that uses it tells the student to choose one in VansPod", async () => {
  await withDevice({}, async link => {
    for (const tool of ["list_files", "read_file"]) {
      const reply = await link.call(tool, { path: "main.py" });
      assert.equal(reply.ok, false, tool);
      assert.equal(reply.error, "no_project_folder", tool);
      assert.match(String(reply.message), /VansPod.*選擇專案資料夾/, tool);
    }
  });
});

it("list_files and read_file answer not_found and invalid_arguments", async () => {
  await withProject({ "main.py": "" }, async folder => {
    await withDevice({ folder }, async link => {
      assert.equal((await link.call("read_file", { path: "missing.py" })).error, "not_found");
      assert.equal((await link.call("list_files", { path: "missing" })).error, "not_found");
      assert.equal((await link.call("read_file", {})).error, "invalid_arguments");
      assert.equal((await link.call("read_file", { path: 42 })).error, "invalid_arguments");
      assert.equal((await link.call("read_file", { path: "." })).error, "invalid_arguments");
      assert.equal((await link.call("list_files", { path: "main.py" })).error, "invalid_arguments");
    });
  });
});

it("write_file writes a new text file only after the student approves, and the approval shows the file name and the content", async () => {
  await withProject({}, async folder => {
    const student = fakeApprover("approved");
    await withDevice({ folder, approver: student.approver }, async link => {
      assert.deepEqual(await link.call("write_file", { path: "src/hello.py", content: "print('你好')\n" }, "w1"), {
        type: "result",
        id: "w1",
        ok: true,
        result: { path: "src/hello.py", created: true },
      });
      assert.equal(await fs.readFile(path.join(folder, "src", "hello.py"), "utf8"), "print('你好')\n");
      assert.equal(student.shown.length, 1);
      const request = student.shown[0]!;
      assert.equal(request.tool, "write_file");
      assert.equal(request.folder, folder);
      assert.match(request.title, /src\/hello\.py/);
      assert.match(request.title, /新檔案/);
      assert.equal(request.body, "print('你好')\n");
    });
  });
});

it("write_file writes nothing when the student denies or the approval times out, and says why", async () => {
  const cases: Array<[ApprovalOutcome, string, RegExp]> = [
    ["denied", "denied", /拒絕/],
    ["timeout", "approval_timeout", /2 分鐘/],
  ];
  for (const [outcome, error, why] of cases) {
    await withProject({ "main.py": "print('old')\n" }, async folder => {
      await withDevice({ folder, approver: fakeApprover(outcome).approver }, async link => {
        for (const target of ["new.py", "main.py"]) {
          const reply = await link.call("write_file", { path: target, content: "print('new')\n" });
          assert.equal(reply.ok, false, `${outcome} ${target}`);
          assert.equal(reply.error, error, `${outcome} ${target}`);
          assert.match(String(reply.message), /沒有寫入/, `${outcome} ${target}`);
          assert.match(String(reply.message), why, `${outcome} ${target}`);
        }
        assert.deepEqual(await fs.readdir(folder), ["main.py"]);
        assert.equal(await fs.readFile(path.join(folder, "main.py"), "utf8"), "print('old')\n");
      });
    });
  }
});

it("write_file on an existing file shows only the changed lines, and replaces the file after approval", async () => {
  const before = ["import os", "", "def main():", "    print('hi')", "", "main()", ""].join("\n");
  const after = ["import os", "", "def main():", "    print('你好')", "    print('bye')", "", "main()", ""].join("\n");
  await withProject({ "app/main.py": before }, async folder => {
    const student = fakeApprover("approved");
    await withDevice({ folder, approver: student.approver }, async link => {
      const reply = await link.call("write_file", { path: "app/main.py", content: after });
      assert.deepEqual(reply.result, { path: "app/main.py", created: false });
      assert.equal(await fs.readFile(path.join(folder, "app", "main.py"), "utf8"), after);
      const request = student.shown[0]!;
      assert.match(request.title, /app\/main\.py/);
      assert.doesNotMatch(request.title, /新檔案/);
      assert.match(request.body, /^- {4}print\('hi'\)$/m);
      assert.match(request.body, /^\+ {4}print\('你好'\)$/m);
      assert.match(request.body, /^\+ {4}print\('bye'\)$/m);
      assert.match(request.body, /第 4 行/);
      assert.doesNotMatch(request.body, /import os/);
    });
  });
});

it("write_file to a Secret File shows the path and no content, old or new; a normal file beside it still shows the change", async () => {
  const KEY = "-----BEGIN PRIVATE KEY-----\nold-secret\n-----END PRIVATE KEY-----\n";
  await withProject({ ".vcstage/connection.key": '{"code":"old-secret"}', "deploy.txt": KEY, ".vcstage/notes.txt": "old-note\n" }, async folder => {
    const student = fakeApprover("approved");
    await withDevice({ folder, approver: student.approver }, async link => {
      const cases: Array<[string, string, RegExp]> = [
        [".vcstage/connection.key", "new-secret\n", /修改檔案/],
        [".env", "KEY=new-secret\n", /寫入新檔案/],
        ["deploy.txt", "new-secret\n", /修改檔案/],
        ["fresh.txt", KEY, /寫入新檔案/],
      ];
      for (const [target, content, title] of cases) {
        assert.equal((await link.call("write_file", { path: target, content })).ok, true, target);
        assert.equal(await fs.readFile(path.join(folder, target), "utf8"), content, target);
        const request = student.shown.at(-1)!;
        assert.match(request.title, title, target);
        assert.equal(request.body, `${target}\n這是機密檔案，不顯示內容`, target);
      }
      assert.equal((await link.call("write_file", { path: ".vcstage/notes.txt", content: "new-note\n" })).ok, true);
      assert.match(student.shown.at(-1)!.body, /^-old-note$/m);
      assert.match(student.shown.at(-1)!.body, /^\+new-note$/m);
    });
  });
});

it("write_file writes outside the Project Folder in the four path forms after the student approves, and replies with the full path", async () => {
  await withHome({ ".gitconfig": "[user]\n" }, async home => {
    await withProject({ "main.py": "" }, async folder => {
      const config = await fs.realpath(path.join(home, ".gitconfig"));
      const fresh = path.join(await fs.realpath(home), "notes", "new.txt");
      const student = fakeApprover("approved");
      await withDevice({ folder, approver: student.approver }, async link => {
        const forms = [config, config.replace(/\\/g, "/"), gitBashPath(config), "~/.gitconfig"];
        for (const [i, form] of forms.entries()) {
          assert.deepEqual((await link.call("write_file", { path: form, content: `v${i}\n` })).result, { path: config, created: false }, form);
          assert.equal(await fs.readFile(config, "utf8"), `v${i}\n`, form);
        }
        assert.deepEqual((await link.call("write_file", { path: "~/notes/new.txt", content: "hi\n" })).result, { path: fresh, created: true });
        assert.equal(await fs.readFile(fresh, "utf8"), "hi\n");
      });
      assert.equal(student.shown.length, 5);
      for (const request of student.shown) {
        assert.equal(request.tool, "write_file");
        assert.equal(request.outside, true);
        assert.equal(request.folder, folder);
        assert.ok(request.title.includes(request.target), request.title);
      }
      assert.deepEqual(student.shown.map(request => request.target), [config, config, config, config, fresh]);
    });
  });
});

it("write_file inside the Project Folder replies with the relative path and has no outside mark; a full path into it is inside", async () => {
  await withProject({ "main.py": "" }, async folder => {
    const student = fakeApprover("approved");
    await withDevice({ folder, approver: student.approver }, async link => {
      assert.deepEqual((await link.call("write_file", { path: path.join(folder, "src", "a.py"), content: "x" })).result, { path: "src/a.py", created: true });
      assert.deepEqual((await link.call("write_file", { path: gitBashPath(path.join(folder, "main.py")), content: "y" })).result, { path: "main.py", created: false });
    });
    assert.deepEqual(student.shown.map(request => [request.target, request.outside ?? false]), [["src/a.py", false], ["main.py", false]]);
  });
});

it("write_file outside the Project Folder writes nothing when the student denies or the approval times out", async () => {
  const cases: Array<[ApprovalOutcome, string]> = [["denied", "denied"], ["timeout", "approval_timeout"]];
  await withProject({ "outside/notes.txt": "keep\n", "project/main.py": "" }, async parent => {
    const folder = path.join(parent, "project");
    for (const [outcome, error] of cases) {
      await withDevice({ folder, approver: fakeApprover(outcome).approver }, async link => {
        for (const target of ["../outside/notes.txt", "../outside/new.txt"]) {
          const reply = await link.call("write_file", { path: target, content: "changed\n" });
          assert.equal(reply.error, error, `${outcome} ${target}`);
          assert.match(String(reply.message), /沒有寫入/, `${outcome} ${target}`);
        }
      });
    }
    assert.equal(await fs.readFile(path.join(parent, "outside", "notes.txt"), "utf8"), "keep\n");
    assert.deepEqual(await fs.readdir(path.join(parent, "outside")), ["notes.txt"]);
  });
});

it("write_file in a Project Folder that is in a wholly secret folder is an Auto Approval Exception", async () => {
  await withHome({ ".ssh/lesson/main.py": "" }, async home => {
    const student = fakeApprover("approved");
    await withDevice({ folder: path.join(home, ".ssh", "lesson"), approver: student.approver }, async link => {
      assert.equal((await link.call("write_file", { path: "notes.txt", content: "hi\n" })).ok, true);
    });
    assert.equal(student.shown[0]!.target, "notes.txt");
    assert.equal(autoApprovalException(student.shown[0]!), "secret_file");
  });
});

it("during Auto Approval, VansPod approves a write outside the Project Folder", async () => {
  await withProject({ "outside/notes.txt": "old\n", "project/main.py": "" }, async parent => {
    const queue = createApprovalQueue();
    queue.startAutoApproval(undefined);
    await withDevice({ folder: path.join(parent, "project"), approver: queue }, async link => {
      assert.equal((await link.call("write_file", { path: "../outside/notes.txt", content: "new\n" })).ok, true);
    });
    queue.denyAll();
    assert.equal(await fs.readFile(path.join(parent, "outside", "notes.txt"), "utf8"), "new\n");
  });
});

it("write_file resolves the path again after the approval, and writes nothing when the path now leads somewhere else", async () => {
  await withProject({ "inside/a.txt": "keep\n", "outside/a.txt": "keep\n", "project/main.py": "" }, async parent => {
    const folder = path.join(parent, "project");
    const door = path.join(folder, "door");
    await fs.symlink(path.join(parent, "inside"), door, "junction");
    // The student approves, but the link changes while the approval is open.
    const approver = {
      async request() {
        await fs.rm(door);
        await fs.symlink(path.join(parent, "outside"), door, "junction");
        return "approved" as const;
      },
    };
    await withDevice({ folder, approver }, async link => {
      const reply = await link.call("write_file", { path: "door/a.txt", content: "changed\n" });
      assert.equal(reply.ok, false);
      assert.equal(reply.error, "failed");
      assert.match(String(reply.message), /沒有寫入/);
    });
    assert.equal(await fs.readFile(path.join(parent, "inside", "a.txt"), "utf8"), "keep\n");
    assert.equal(await fs.readFile(path.join(parent, "outside", "a.txt"), "utf8"), "keep\n");
  });
});

it("write_file checks its arguments before it asks the student", async () => {
  await withProject({ "src/main.py": "" }, async folder => {
    const student = fakeApprover("approved");
    await withDevice({ folder, approver: student.approver }, async link => {
      assert.equal((await link.call("write_file", { path: "src", content: "x" })).error, "invalid_arguments");
      assert.equal((await link.call("write_file", { path: "a.py" })).error, "invalid_arguments");
      assert.equal((await link.call("write_file", { content: "x" })).error, "invalid_arguments");
      assert.equal(student.shown.length, 0);
    });
  });
  await withDevice({}, async link => {
    assert.equal((await link.call("write_file", { path: "a.py", content: "x" })).error, "no_project_folder");
  });
});
