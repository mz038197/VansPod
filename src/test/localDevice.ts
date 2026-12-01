import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDeviceConnection } from "../deviceConnection";
import type { ApprovalOutcome, ApprovalRequest, Approver } from "../localToolApproval";
import type { CommandLog } from "../localCommands";
import { createLocalTools, type LocalSystem } from "../localTools";
import { withFakeRelay, type RelayConnection } from "./fakeRelay";

// Helpers for Local Tool tests: a Device with the real Local Tools on a fake relay, and a Project Folder.

/** A fake student: answers every Local Tool Approval with `outcome` and keeps what it was shown. */
export function fakeApprover(outcome: ApprovalOutcome) {
  const shown: ApprovalRequest[] = [];
  const approver: Approver = { async request(request) { shown.push(request); return outcome; } };
  return { approver, shown };
}

export const SYSTEM: LocalSystem = {
  os: () => "Windows 11 (10.0.26300, x64)",
  gitBash: async () => "C:\\Program Files\\Git\\bin\\bash.exe",
  python: async () => "Python 3.12.7",
};

/** Connects a Device that answers with the real Local Tools, then hands over the relay side. */
export async function withDevice(options: { folder?: string; system?: LocalSystem; approver?: Approver; commands?: CommandLog }, run: (link: RelayConnection) => Promise<void>) {
  await withFakeRelay(async relay => {
    const connection = createDeviceConnection({
      url: relay.url,
      device: "ALICE-LAPTOP",
      handle: createLocalTools({
        projectFolder: () => options.folder,
        system: options.system ?? SYSTEM,
        approver: options.approver ?? fakeApprover("denied").approver,
        ...(options.commands ? { commands: options.commands } : {}),
      }),
      retry: { firstMs: 20, maxMs: 80 },
    });
    connection.start("vcr_sk_student");
    const link = await relay.nextConnection();
    await link.accept();
    try { await run(link); } finally { connection.stop(); }
  });
}

/** A temporary Project Folder with `files` (path from the folder -> content). */
export async function withProject(files: Record<string, string>, run: (folder: string) => Promise<void>) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "vanspod-project-"));
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(folder, name)), { recursive: true });
    await fs.writeFile(path.join(folder, name), content);
  }
  try { await run(folder); } finally { await fs.rm(folder, { recursive: true, force: true }); }
}
