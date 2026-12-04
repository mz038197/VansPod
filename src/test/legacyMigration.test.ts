import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { createPlatformConnectionStorage } from "../platformStorage";
import { StorageError } from "../storageErrors";
import { protectedFiles } from "../windowsSecureStorage";

const LEGACY_KEY = "synthetic-legacy-private-key";

it("startup removes a legacy plaintext connection file once and starts not connected, with no conversion", { skip: process.platform !== "win32" }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "classroom-legacy-"));
  const file = path.join(root, "connection.json");
  try {
    await fs.writeFile(file, JSON.stringify({ apiKey: LEGACY_KEY, session: { class_name: "舊課堂" }, nickname: "舊暱稱", mode: "classroom" }));
    const storage = createPlatformConnectionStorage(file);
    const results = await Promise.all([storage.getConnection(), storage.getConnection(), storage.getConnection()]);
    for (const connection of results) assert.equal(connection, undefined);
    assert.deepEqual(await fs.readdir(root), []);
    assert.equal(await createPlatformConnectionStorage(file).getConnection(), undefined);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

it("failed legacy deletion blocks the key and gives controlled manual cleanup guidance", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "classroom-legacy-locked-"));
  const file = path.join(root, "connection.json");
  try {
    const plaintext = JSON.stringify({ apiKey: LEGACY_KEY });
    await fs.writeFile(file, plaintext);
    const storage = createPlatformConnectionStorage(file, {
      platform: "darwin",
      files: { ...protectedFiles, async remove(target) {
        if (target === file) throw new Error(LEGACY_KEY);
        return protectedFiles.remove(target);
      } },
    });
    await assert.rejects(storage.getConnection(), error => error instanceof StorageError && error.code === "legacy-cleanup-failed" && error.message.includes("手動") && !error.message.includes(LEGACY_KEY));
    assert.equal(await fs.readFile(file, "utf8"), plaintext);
    await assert.rejects(storage.getConnection(), error => error instanceof StorageError && error.code === "legacy-cleanup-failed");
    await assert.rejects(storage.setConnection({ version: 2, apiKey: "synthetic-next-key", mode: "native" }, { allowTemporary: true }), error => error instanceof StorageError && error.code === "clear-failed");
    assert.equal(await fs.readFile(file, "utf8"), plaintext);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

it("unsupported platforms remove legacy plaintext, start not connected, and use memory after a new connection", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "classroom-legacy-linux-"));
  const file = path.join(root, "connection.json");
  try {
    await fs.writeFile(file, JSON.stringify({ apiKey: LEGACY_KEY }));
    const storage = createPlatformConnectionStorage(file, { platform: "linux" });
    assert.equal(await storage.getConnection(), undefined);
    assert.deepEqual(await fs.readdir(root), []);
    const replacement = { version: 2 as const, apiKey: "synthetic-new-key", mode: "native" as const };
    assert.deepEqual(await storage.setConnection(replacement, { allowTemporary: true }), { persistence: "temporary" });
    assert.deepEqual(await storage.getConnection(), replacement);
    assert.equal(await createPlatformConnectionStorage(file, { platform: "linux" }).getConnection(), undefined);
    assert.deepEqual(await fs.readdir(root), []);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
