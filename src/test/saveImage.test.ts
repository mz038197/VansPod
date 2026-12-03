import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { it } from "node:test";
import { createRemoteAgentLog } from "../remoteAgentLog";
import { readProjectImage } from "../saveImage";
import { fakeApprover, withDevice, withProject } from "./localDevice";

// A real 2 x 3 PNG (1 x 1 would hide a width/height swap).
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAEklEQVR4nGP4z8AARAwM/xkYAEn0B/kgCMB1AAAAAElFTkSuQmCC",
  "base64",
);

function image(fileName: string, bytes = PNG, mimeType = "image/png") {
  return { data: bytes.toString("base64"), mime_type: mimeType, file_name: fileName };
}

it("save_image saves the image under images/ after the student approves, and makes the folder", async () => {
  await withProject({ "main.py": "" }, async folder => {
    const student = fakeApprover("approved");
    await withDevice({ folder, approver: student.approver }, async link => {
      assert.deepEqual(await link.call("save_image", image("image-20261201-101500.png"), "s1"), {
        type: "result",
        id: "s1",
        ok: true,
        result: { path: "images/image-20261201-101500.png" },
      });
      assert.deepEqual(await fs.readFile(path.join(folder, "images", "image-20261201-101500.png")), PNG);
    });
  });
});

it("the save_image approval shows the file name, the size, and the dimensions, never the image data", async () => {
  await withProject({}, async folder => {
    const student = fakeApprover("approved");
    await withDevice({ folder, approver: student.approver }, async link => {
      await link.call("save_image", image("cat.png"));
      assert.equal(student.shown.length, 1);
      const request = student.shown[0]!;
      assert.equal(request.tool, "save_image");
      assert.equal(request.folder, folder);
      assert.match(request.title, /images\/cat\.png/);
      assert.match(request.body, /2 × 3/);
      assert.match(request.body, new RegExp(`${PNG.length} 位元組`));
      assert.ok(!request.body.includes(PNG.toString("base64").slice(0, 20)));
      assert.ok(request.body.length < 200);
    });
  });
});

it("save_image never overwrites a file; it picks a new name", async () => {
  await withProject({ "images/cat.png": "old", "images/cat-2.png": "old 2" }, async folder => {
    await withDevice({ folder, approver: fakeApprover("approved").approver }, async link => {
      assert.deepEqual((await link.call("save_image", image("cat.png"))).result, { path: "images/cat-3.png" });
      assert.equal(await fs.readFile(path.join(folder, "images", "cat.png"), "utf8"), "old");
      assert.equal(await fs.readFile(path.join(folder, "images", "cat-2.png"), "utf8"), "old 2");
      assert.deepEqual(await fs.readFile(path.join(folder, "images", "cat-3.png")), PNG);
    });
  });
});

it("save_image uses only the base name, so the image stays inside images/", async () => {
  await withProject({}, async folder => {
    await withDevice({ folder, approver: fakeApprover("approved").approver }, async link => {
      assert.deepEqual((await link.call("save_image", image("../../evil.png"))).result, { path: "images/evil.png" });
      assert.deepEqual((await link.call("save_image", image("..\\sub\\dog.png"))).result, { path: "images/dog.png" });
      assert.deepEqual(await fs.readdir(folder), ["images"]);
    });
  });
});

it("save_image saves nothing when the student denies or the approval times out, and says the image was not saved", async () => {
  for (const [outcome, error] of [["denied", "denied"], ["timeout", "approval_timeout"]] as const) {
    await withProject({}, async folder => {
      await withDevice({ folder, approver: fakeApprover(outcome).approver }, async link => {
        const reply = await link.call("save_image", image("cat.png"));
        assert.equal(reply.ok, false, outcome);
        assert.equal(reply.error, error, outcome);
        assert.match(String(reply.message), /沒有儲存圖片/, outcome);
        assert.deepEqual(await fs.readdir(folder), [], outcome);
      });
    });
  }
});

it("save_image checks its arguments before it asks the student", async () => {
  await withProject({}, async folder => {
    const student = fakeApprover("approved");
    await withDevice({ folder, approver: student.approver }, async link => {
      const bad = [
        { mime_type: "image/png", file_name: "a.png" },
        { ...image("a.png"), data: "not base64 !!" },
        { ...image("a.png"), data: "" },
        { ...image("a.svg"), mime_type: "image/svg+xml" },
      ];
      for (const args of bad) assert.equal((await link.call("save_image", args)).error, "invalid_arguments", JSON.stringify(args).slice(0, 80));
      assert.equal(student.shown.length, 0);
      assert.deepEqual(await fs.readdir(folder), []);
    });
  });
  await withDevice({}, async link => {
    assert.equal((await link.call("save_image", image("a.png"))).error, "no_project_folder");
  });
});

it("the save_image approval reads the dimensions from a JPEG header too", async () => {
  // SOI, an APP0 segment, then SOF0 with height 480 and width 640.
  const jpeg = Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x06, 0x4a, 0x46, 0x49, 0x46,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x01, 0x01, 0x11, 0x00,
  ]);
  await withProject({}, async folder => {
    const student = fakeApprover("approved");
    await withDevice({ folder, approver: student.approver }, async link => {
      assert.deepEqual((await link.call("save_image", image("photo.jpg", jpeg, "image/jpeg"))).result, { path: "images/photo.jpg" });
      assert.match(student.shown[0]!.body, /640 × 480/);
    });
  });
});

it("save_image refuses an images folder that is a link out of the Project Folder", async () => {
  await withProject({ "outside/keep.txt": "keep", "project/main.py": "" }, async parent => {
    const folder = path.join(parent, "project");
    await fs.symlink(path.join(parent, "outside"), path.join(folder, "images"), "junction");
    await withDevice({ folder, approver: fakeApprover("approved").approver }, async link => {
      assert.equal((await link.call("save_image", image("cat.png"))).error, "outside_project_folder");
      assert.deepEqual(await fs.readdir(path.join(parent, "outside")), ["keep.txt"]);
    });
  });
});

it("the Remote Agent Log keeps only the path of a saved image, never the image data", async () => {
  await withProject({ "images/cat.png": "old" }, async folder => {
    const log = createRemoteAgentLog();
    await withDevice({ folder, log, approver: fakeApprover("approved").approver }, async link => {
      const reply = await link.call("save_image", image("cat.png"));
      const entry = log.list()[0]!;
      assert.deepEqual([entry.tool, entry.target, entry.state, entry.approval], ["save_image", "images/cat-2.png", "done", "approved"]);
      assert.deepEqual(entry.reply, { ok: true, result: reply.result });
      assert.ok(!JSON.stringify(log.list()).includes(PNG.toString("base64").slice(0, 20)));
    });
  });
});

it("the page reads a saved image from the disk, only from images/ in the Project Folder", async () => {
  await withProject({ "images/cat.png": "", "main.py": "x", "images/notes.txt": "x" }, async folder => {
    await fs.writeFile(path.join(folder, "images", "cat.png"), PNG);
    assert.deepEqual(await readProjectImage(folder, "images/cat.png"), { bytes: PNG, mimeType: "image/png" });
    for (const requested of ["main.py", "images/notes.txt", "images/../main.py", "../cat.png", "images/gone.png", "images", ""]) {
      assert.equal(await readProjectImage(folder, requested), undefined, requested);
    }
    assert.equal(await readProjectImage(undefined, "images/cat.png"), undefined);
  });
});
