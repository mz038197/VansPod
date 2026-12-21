import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDeviceConnection } from "../deviceConnection";
import type { ApprovalOutcome, ApprovalRequest, Approver } from "../localToolApproval";
import { createLocalTools, type LocalSystem } from "../localTools";
import type { RemoteAgentLog } from "../remoteAgentLog";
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
export async function withDevice(options: { folder?: string; system?: LocalSystem; approver?: Approver; log?: RemoteAgentLog; vcstageAnswerTimeoutMs?: number; vcstageRunTimeoutMs?: number }, run: (link: RelayConnection) => Promise<void>) {
  await withFakeRelay(async relay => {
    const connection = createDeviceConnection({
      url: relay.url,
      device: "ALICE-LAPTOP",
      handle: createLocalTools({
        projectFolder: () => options.folder,
        system: options.system ?? SYSTEM,
        approver: options.approver ?? fakeApprover("denied").approver,
        ...(options.log ? { log: options.log } : {}),
        ...(options.vcstageAnswerTimeoutMs ? { vcstageAnswerTimeoutMs: options.vcstageAnswerTimeoutMs } : {}),
        ...(options.vcstageRunTimeoutMs ? { vcstageRunTimeoutMs: options.vcstageRunTimeoutMs } : {}),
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

/**
 * A temporary home folder for `~`: HOME and USERPROFILE point at it while `run` runs.
 * APPDATA and LOCALAPPDATA point at `AppData/Roaming` and `AppData/Local` in it, and
 * GH_CONFIG_DIR and XDG_CONFIG_HOME are unset. Tests never touch the real home folder.
 */
export async function withHome(files: Record<string, string>, run: (home: string) => Promise<void>) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "vanspod-home-"));
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(home, name)), { recursive: true });
    await fs.writeFile(path.join(home, name), content);
  }
  const saved = {
    HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, APPDATA: process.env.APPDATA,
    LOCALAPPDATA: process.env.LOCALAPPDATA, GH_CONFIG_DIR: process.env.GH_CONFIG_DIR, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.APPDATA = path.join(home, "AppData", "Roaming");
  process.env.LOCALAPPDATA = path.join(home, "AppData", "Local");
  delete process.env.GH_CONFIG_DIR;
  delete process.env.XDG_CONFIG_HOME;
  try { await run(home); } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await fs.rm(home, { recursive: true, force: true });
  }
}

/** The Git Bash form of a Windows path: C:\Users\a -> /c/Users/a. */
export function gitBashPath(windowsPath: string): string {
  return windowsPath.replace(/^([A-Za-z]):[\\/]/, (_, drive: string) => `/${drive.toLowerCase()}/`).replace(/\\/g, "/");
}
