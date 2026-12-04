// The tray channel: VansPod and its own tray process (scripts/tray.ps1) talk over the tray
// process's stdin and stdout. Nothing else can write to those pipes, so only VansPod's own tray
// can decide a Local Tool Approval from outside the page. There is no HTTP route for the tray.
//
// One JSON object per line. VansPod escapes every non-ASCII character, so the tray reads the
// text correctly with any console code page.
//
// VansPod -> tray:
//   {"type":"state","access":boolean,"autoApproval":null|{label,endsAt?,secondsLeft?},
//    "approval":null|{id,tool,title,body,folder,device,secondsLeft,waiting,exception?,outside?}}
//     Sent when the tray connects and each time the state changes. The tray counts secondsLeft down itself.
//     outside is true when the path is outside the Project Folder (ADR 0016); the popup shows 專案資料夾外.
//     autoApproval is null when Auto Approval is off; without endsAt and secondsLeft it lasts until the switch turns off.
//     endsAt is the end time in milliseconds since 1970 (結束時間).
//     exception is the reason an Auto Approval Exception still asks the student (ADR 0014).
//   {"type":"refused","message":string}
//     The tray asked to turn Local Tool Access or Auto Approval on, and it stayed off. `message` says why.
// tray -> VansPod:
//   {"type":"decide","id":string,"decision":"approve"|"deny"}   The student clicked 允許 or 拒絕.
//   {"type":"access","on":boolean}                               The student clicked 允許 Agent 使用這台電腦.
//   {"type":"auto_approval_start","duration":"10"|"30"|"until_off"}
//     The student chose a time in 自動允許 ▾ on the Approval Popup and confirmed the reminder.
//   {"type":"auto_approval_stop"}                                The student clicked 停止自動允許.
// Other lines are ignored.
import type { Readable, Writable } from "node:stream";
import { AUTO_APPROVAL_DURATIONS, AUTO_APPROVAL_NEEDS_ACCESS, type AutoApprovalDuration, type ClassroomApp } from "./classroomApp";

/** Why Auto Approval from the tray stayed off: it needs Local Tool Access. */
export { AUTO_APPROVAL_NEEDS_ACCESS };

export type TrayApp = Pick<ClassroomApp, "setLocalToolAccess" | "decideLocalToolApproval" | "startAutoApproval" | "stopAutoApproval"> & {
  view(): { localTools?: ReturnType<ClassroomApp["view"]>["localTools"] };
};

export type TrayChannel = {
  /** Sends the state again if it changed. Call it when an approval or Local Tool Access changes. */
  update(): void;
  /** Stops reading and sending. */
  close(): void;
};

/** The popup shows this much of the body. On the page, 「顯示全部」 shows all of it. */
export const TRAY_BODY_CHARS = 2_000;

function trayText(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}\n…（內容太長，完整內容請看 VansPod 頁面）`;
}

/** JSON with every character outside printable ASCII escaped. */
function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[^\x20-\x7e]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function createTrayChannel(options: { input: Readable; output: Writable; app: TrayApp }): TrayChannel {
  const { input, output, app } = options;
  let closed = false;
  let lastState: string | undefined;
  let buffer = "";

  const send = (message: unknown) => {
    if (closed || output.destroyed || output.writableEnded) return;
    try { output.write(`${asciiJson(message)}\n`); } catch { /* the tray has gone */ }
  };

  const state = (local: ReturnType<TrayApp["view"]>["localTools"]) => {
    const shown = local?.approval;
    const auto = local?.autoApproval;
    return {
      type: "state",
      access: local?.on ?? false,
      autoApproval: auto ? { label: auto.label, ...(auto.endsAt === undefined ? {} : { endsAt: auto.endsAt, secondsLeft: auto.secondsLeft }) } : null,
      approval: shown ? {
        id: shown.id,
        tool: shown.tool,
        title: trayText(shown.title, 200),
        body: trayText(shown.body, TRAY_BODY_CHARS),
        folder: shown.folder,
        device: shown.device,
        secondsLeft: shown.secondsLeft,
        waiting: shown.waiting,
        ...(shown.exception ? { exception: shown.exception } : {}),
        ...(shown.outside ? { outside: true } : {}),
      } : null,
    };
  };

  const update = () => {
    if (closed) return;
    const local = app.view().localTools;
    const current = state(local);
    // secondsLeft alone does not make a new state: the tray counts down itself.
    // A new end time of Auto Approval does.
    const key = JSON.stringify({
      ...current,
      autoApproval: current.autoApproval && { ...current.autoApproval, secondsLeft: 0 },
      approval: current.approval && { ...current.approval, secondsLeft: 0 },
    });
    if (key === lastState) return;
    lastState = key;
    send(current);
  };

  const receive = async (line: string) => {
    let message: unknown;
    try { message = JSON.parse(line.replace(/^﻿/, "").trim()); } catch { return; }
    if (!message || typeof message !== "object") return;
    const { type, id, decision, on, duration } = message as Record<string, unknown>;
    if (type === "decide" && typeof id === "string" && (decision === "approve" || decision === "deny")) {
      app.decideLocalToolApproval(id, decision);
      update();
    } else if (type === "access" && typeof on === "boolean") {
      try { await app.setLocalToolAccess(on); } catch { /* the state below tells the tray */ }
      if (closed) return;
      const local = app.view().localTools;
      if (on && !local?.on && local?.message) send({ type: "refused", message: local.message });
      update();
    } else if (type === "auto_approval_start" && typeof duration === "string" && Object.hasOwn(AUTO_APPROVAL_DURATIONS, duration)) {
      if (!app.startAutoApproval(duration as AutoApprovalDuration)) send({ type: "refused", message: AUTO_APPROVAL_NEEDS_ACCESS });
      update();
    } else if (type === "auto_approval_stop") {
      app.stopAutoApproval();
      update();
    }
  };

  const onData = (chunk: Buffer | string) => {
    if (closed) return;
    buffer += chunk.toString();
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) void receive(line);
  };
  input.on("data", onData);
  output.on("error", () => { /* the tray has gone; the process exit handler cleans up */ });

  update();
  return {
    update,
    close() {
      closed = true;
      input.off("data", onData);
    },
  };
}
