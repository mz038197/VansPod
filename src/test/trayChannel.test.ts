import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { AUTO_APPROVAL_DURATIONS, type LocalToolAccessView } from "../classroomApp";
import { AUTO_APPROVAL_EXCEPTION_LABELS, createApprovalQueue, type ApprovalQueue, type ApprovalRequest } from "../localToolApproval";
import { createTrayChannel, type TrayApp } from "../trayChannel";

const run = promisify(execFile);
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const REQUEST: ApprovalRequest = { tool: "write_file", title: "寫入新檔案 hello.py", body: "print('hi')\n", target: "hello.py", folder: "D:\\lesson" };

/** The VansPod side as the tray sees it: Local Tool Access and the real approval queue. */
function fakeApp(queue: ApprovalQueue) {
  let on = false;
  const calls: boolean[] = [];
  const starts: string[] = [];
  const stops: true[] = [];
  const app: TrayApp = {
    view() {
      const local: LocalToolAccessView = { on, state: on ? "connected" : "off", device: "ALICE-LAPTOP" };
      const shown = queue.shown();
      if (shown) {
        local.approval = {
          id: shown.id, tool: shown.request.tool, title: shown.request.title, body: shown.request.body, folder: shown.request.folder,
          device: "ALICE-LAPTOP", secondsLeft: Math.ceil((shown.expiresAt - Date.now()) / 1000), waiting: shown.waiting,
          ...(shown.exception ? { exception: AUTO_APPROVAL_EXCEPTION_LABELS[shown.exception] } : {}),
          ...(shown.request.outside ? { outside: true } : {}),
        };
      }
      const auto = queue.autoApproval();
      if (auto) {
        local.autoApproval = auto.endsAt === undefined
          ? { label: "直到關閉開關" }
          : { label: "10 分鐘", endsAt: auto.endsAt, secondsLeft: Math.ceil((auto.endsAt - Date.now()) / 1000) };
      }
      return { localTools: local };
    },
    async setLocalToolAccess(value) { calls.push(value); if (value && !on) on = true; else if (!value) on = false; },
    decideLocalToolApproval: (id, decision) => queue.decide(id, decision),
    startAutoApproval(duration) {
      starts.push(duration);
      if (!on) return false;
      queue.startAutoApproval(duration === "until_off" ? undefined : Number(duration) * 60_000);
      return true;
    },
    stopAutoApproval() { stops.push(true); queue.stopAutoApproval(); },
  };
  return { app, calls, starts, stops, setOn(value: boolean) { on = value; } };
}

/** Connects a channel to two pipes. `tray` writes like the tray script; `lines` holds what VansPod sent. */
function connect(app: TrayApp) {
  const toTray = new PassThrough();
  const fromTray = new PassThrough();
  const raw: string[] = [];
  let buffer = "";
  toTray.on("data", chunk => {
    buffer += chunk.toString("utf8");
    const parts = buffer.split("\n");
    buffer = parts.pop()!;
    raw.push(...parts);
  });
  const channel = createTrayChannel({ input: fromTray, output: toTray, app });
  const messages = () => raw.map(line => JSON.parse(line));
  const last = () => messages().at(-1);
  const tray = (message: unknown) => fromTray.write(`${typeof message === "string" ? message : JSON.stringify(message)}\r\n`);
  return { channel, raw, messages, last, tray, fromTray, toTray };
}

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await pause(5);
  assert.ok(check(), "the condition did not become true");
}

it("tells the tray the state when it connects: access off and nothing waiting", async () => {
  const queue = createApprovalQueue();
  const link = connect(fakeApp(queue).app);
  await until(() => link.raw.length > 0);
  assert.deepEqual(link.last(), { type: "state", access: false, autoApproval: null, approval: null });
});

it("sends the shown approval with the Device, the folder, the time left, and the count of the others", async () => {
  const queue = createApprovalQueue();
  const link = connect(fakeApp(queue).app);
  const first = queue.request({ ...REQUEST });
  link.channel.update();
  void queue.request({ ...REQUEST, title: "寫入新檔案 later.py" });
  link.channel.update();
  await until(() => link.last()?.approval?.waiting === 1);
  const approval = link.last().approval;
  assert.equal(approval.id, queue.shown()!.id);
  assert.equal(approval.tool, "write_file");
  assert.equal(approval.title, "寫入新檔案 hello.py");
  assert.equal(approval.body, "print('hi')\n");
  assert.equal(approval.folder, "D:\\lesson");
  assert.equal(approval.device, "ALICE-LAPTOP");
  assert.ok(approval.secondsLeft > 110 && approval.secondsLeft <= 120);
  queue.denyAll();
  await first;
});

it("a decision from the tray decides the shown approval, and only the first decision counts", async () => {
  const queue = createApprovalQueue();
  const link = connect(fakeApp(queue).app);
  const outcome = queue.request({ ...REQUEST });
  const id = queue.shown()!.id;
  link.tray({ type: "decide", id, decision: "approve" });
  assert.equal(await outcome, "approved");
  const next = queue.request({ ...REQUEST, title: "second" });
  link.tray({ type: "decide", id, decision: "deny" });
  await pause(20);
  assert.equal(queue.shown()?.request.title, "second");
  link.tray({ type: "decide", id: queue.shown()!.id, decision: "deny" });
  assert.equal(await next, "denied");
});

it("a decision on the page closes the popup at once, and the tray's late click does nothing", async () => {
  const queue = createApprovalQueue();
  const { app } = fakeApp(queue);
  const link = connect(app);
  queue.subscribe(() => link.channel.update());
  const first = queue.request({ ...REQUEST });
  const id = queue.shown()!.id;
  await until(() => link.last()?.approval?.id === id);
  assert.equal(app.decideLocalToolApproval(id, "deny"), true);
  await until(() => link.last()?.approval === null);
  assert.equal(await first, "denied");
  const second = queue.request({ ...REQUEST, title: "second" });
  link.tray({ type: "decide", id, decision: "approve" });
  await pause(20);
  assert.equal(queue.shown()?.request.title, "second");
  queue.denyAll();
  assert.equal(await second, "access_off");
});

it("the tray menu turns Local Tool Access on and off, and the tray learns the result", async () => {
  const queue = createApprovalQueue();
  const fake = fakeApp(queue);
  const link = connect(fake.app);
  link.tray({ type: "access", on: true });
  await until(() => link.last()?.access === true);
  link.tray({ type: "access", on: false });
  await until(() => link.last()?.access === false);
  assert.deepEqual(fake.calls, [true, false]);
});

it("the tray hears when the page changes the switch", async () => {
  const queue = createApprovalQueue();
  const fake = fakeApp(queue);
  const link = connect(fake.app);
  await until(() => link.raw.length === 1);
  fake.setOn(true);
  link.channel.update();
  await until(() => link.last()?.access === true);
  link.channel.update();
  await pause(20);
  assert.equal(link.raw.length, 2, "an unchanged state is not sent again");
});

it("a failed switch tells the tray why it stayed off", async () => {
  const app: TrayApp = {
    view: () => ({ localTools: { on: false, state: "off", device: "ALICE-LAPTOP", message: "請先在「教室設定」按「連線」。" } }),
    async setLocalToolAccess() { /* stays off */ },
    decideLocalToolApproval: () => false,
    startAutoApproval: () => false,
    stopAutoApproval() { /* nothing to stop */ },
  };
  const link = connect(app);
  link.tray({ type: "access", on: true });
  await until(() => link.messages().some(message => message.type === "refused"));
  assert.deepEqual(link.messages().find(message => message.type === "refused"), { type: "refused", message: "請先在「教室設定」按「連線」。" });
});

it("the state carries Auto Approval with its time left, and the reason of a shown exception", async () => {
  const queue = createApprovalQueue();
  const fake = fakeApp(queue);
  fake.setOn(true);
  const link = connect(fake.app);
  queue.subscribe(() => link.channel.update());
  await until(() => link.raw.length === 1);
  assert.equal(link.last().autoApproval, null);
  queue.startAutoApproval(10 * 60_000);
  await until(() => link.last()?.autoApproval);
  const auto = link.last().autoApproval;
  assert.equal(auto.label, "10 分鐘");
  assert.ok(auto.secondsLeft > 590 && auto.secondsLeft <= 600);
  assert.equal(auto.endsAt, queue.autoApproval()!.endsAt);
  const secret = queue.request({ ...REQUEST, title: "寫入 .env", target: ".env" });
  await until(() => link.last()?.approval);
  assert.equal(link.last().approval.exception, "碰到機密檔案");
  queue.stopAutoApproval();
  await until(() => link.last()?.autoApproval === null);
  queue.denyAll();
  await secret;
});

it("the state marks an approval outside the Project Folder, so the Approval Popup shows 「專案資料夾外」", async () => {
  const queue = createApprovalQueue();
  const fake = fakeApp(queue);
  fake.setOn(true);
  const link = connect(fake.app);
  queue.subscribe(() => link.channel.update());
  const inside = queue.request(REQUEST);
  await until(() => link.last()?.approval);
  assert.equal(link.last().approval.outside, undefined);
  queue.denyAll();
  await inside;
  const outside = queue.request({ tool: "read_file", title: "讀取檔案 C:\\Users\\alice\\notes.txt", body: "C:\\Users\\alice\\notes.txt", target: "C:\\Users\\alice\\notes.txt", folder: "D:\\lesson", outside: true });
  await until(() => link.last()?.approval?.tool === "read_file");
  assert.equal(link.last().approval.outside, true);
  queue.denyAll();
  await outside;
});

it("the Approval Popup starts Auto Approval with a duration, and the tray menu stops it", async () => {
  const queue = createApprovalQueue();
  const fake = fakeApp(queue);
  fake.setOn(true);
  const link = connect(fake.app);
  const waiting = queue.request({ ...REQUEST });
  link.tray({ type: "auto_approval_start", duration: "30" });
  assert.equal(await waiting, "auto");
  await until(() => link.last()?.autoApproval?.secondsLeft > 1_700);
  link.tray({ type: "auto_approval_stop" });
  await until(() => link.last()?.autoApproval === null);
  link.tray({ type: "auto_approval_start", duration: "until_off" });
  await until(() => link.last()?.autoApproval?.label === "直到關閉開關");
  assert.equal(link.last().autoApproval.secondsLeft, undefined);
  assert.deepEqual(fake.starts, ["30", "until_off"]);
  assert.equal(fake.stops.length, 1);
  queue.stopAutoApproval();
});

it("Auto Approval from the tray with the switch off stays off and tells the tray why", async () => {
  const queue = createApprovalQueue();
  const fake = fakeApp(queue);
  const link = connect(fake.app);
  link.tray({ type: "auto_approval_start", duration: "10" });
  await until(() => link.messages().some(message => message.type === "refused"));
  assert.match(link.messages().find(message => message.type === "refused").message, /允許 Agent 使用這台電腦/);
  assert.equal(queue.autoApproval(), undefined);
});

it("ignores lines that are not tray messages", async () => {
  const queue = createApprovalQueue();
  const fake = fakeApp(queue);
  const link = connect(fake.app);
  const outcome = queue.request({ ...REQUEST });
  const id = queue.shown()!.id;
  for (const line of ["not json", "\ufeff", "{}", "[]", "null", JSON.stringify({ type: "decide", id, decision: "yes" }), JSON.stringify({ type: "decide", id: 1, decision: "approve" }), JSON.stringify({ type: "access", on: "1" }), JSON.stringify({ type: "auto_approval_start", duration: "5" }), JSON.stringify({ type: "auto_approval_start", duration: 10 }), JSON.stringify({ type: "auto_approval_start" })]) link.tray(line);
  await pause(30);
  assert.equal(queue.shown()?.id, id);
  assert.deepEqual(fake.calls, []);
  assert.deepEqual(fake.starts, []);
  link.tray(`\ufeff${JSON.stringify({ type: "decide", id, decision: "approve" })}`);
  assert.equal(await outcome, "approved");
});

it("sends plain ASCII lines, so the tray reads Chinese text with any console code page", async () => {
  const queue = createApprovalQueue();
  const link = connect(fakeApp(queue).app);
  void queue.request({ ...REQUEST });
  link.channel.update();
  await until(() => link.last()?.approval);
  for (const line of link.raw) assert.match(line, /^[\x20-\x7e]*$/);
  assert.equal(link.last().approval.title, "寫入新檔案 hello.py");
  queue.denyAll();
});

it("cuts a long body for the popup and points to the page for the rest", async () => {
  const queue = createApprovalQueue();
  const link = connect(fakeApp(queue).app);
  void queue.request({ ...REQUEST, body: "x".repeat(50_000) });
  link.channel.update();
  await until(() => link.last()?.approval);
  const body: string = link.last().approval.body;
  assert.ok(body.length < 2_200);
  assert.ok(body.startsWith("x".repeat(2_000)));
  assert.match(body, /VansPod 頁面/);
  queue.denyAll();
});

it("stops after close, and a closed tray pipe does not throw", async () => {
  const queue = createApprovalQueue();
  const fake = fakeApp(queue);
  const link = connect(fake.app);
  await until(() => link.raw.length === 1);
  link.channel.close();
  fake.setOn(true);
  link.channel.update();
  link.tray({ type: "access", on: true });
  await pause(20);
  assert.equal(link.raw.length, 1);
  assert.deepEqual(fake.calls, []);
  assert.deepEqual(fake.starts, []);
  const other = connect(fake.app);
  other.toTray.destroy();
  fake.setOn(false);
  assert.doesNotThrow(() => other.channel.update());
});

it("the tray script parses in Windows PowerShell and uses the channel's message types", { skip: process.platform !== "win32" }, async () => {
  const script = path.join(__dirname, "..", "..", "scripts", "tray.ps1");
  const check = "$errors = $null; [System.Management.Automation.Language.Parser]::ParseInput([IO.File]::ReadAllText($env:TRAY_SCRIPT, [Text.Encoding]::UTF8), [ref]$null, [ref]$errors) | Out-Null; $errors.Count";
  const { stdout } = await run("powershell.exe", ["-NoProfile", "-Command", check], { env: { ...process.env, TRAY_SCRIPT: script } });
  assert.equal(stdout.trim(), "0");
  const text = await fs.readFile(script, "utf8");
  for (const word of ["type = 'decide'", "type = 'access'", "-eq 'state'", "-eq 'refused'", "允許 Agent 使用這台電腦", "ShowInTaskbar = $false", "MouseOnlyButton"]) assert.ok(text.includes(word), word);
  // Auto Approval (ADR 0014): the popup's 自動允許 ▾ with its reminder, the menu's stop item, and the exception reason.
  for (const word of ["type = 'auto_approval_start'", "type = 'auto_approval_stop'", "自動允許 ▾", "停止自動允許", "自動允許中", "確定打開", "直接執行指令、寫入檔案、儲存圖片和使用我的工具。", "藏著給 Agent 的指令", "Agent 可以不問你就讀取這台電腦上的檔案（機密檔案除外），並把內容送到遠端。", "$state.autoApproval", "$approval.exception"]) assert.ok(text.includes(word), word);
  // A path outside the Project Folder (ADR 0016).
  for (const word of ["$approval.outside", "專案資料夾外"]) assert.ok(text.includes(word), word);
  for (const duration of Object.keys(AUTO_APPROVAL_DURATIONS)) assert.ok(text.includes(`'${duration}'`), duration);
  for (const { label } of Object.values(AUTO_APPROVAL_DURATIONS)) assert.ok(text.includes(label), label);
  assert.doesNotMatch(text, /AcceptButton\s*=/);
  assert.doesNotMatch(text, /Agent Builder/);
});
