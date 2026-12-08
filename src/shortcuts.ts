import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { detectInstallation, type Installation } from "./installations";

type NpmInstallation = Extract<Installation, { kind: "npm" }>;

/** The parts of a Windows .lnk file that VansPod writes and reads. */
export type ShortcutLink = { target: string; arguments: string; icon: string; minimized: boolean };

export interface ShortcutStore {
  /** The shortcut in file, or undefined when there is no file. */
  read(file: string): Promise<ShortcutLink | undefined>;
  write(file: string, link: ShortcutLink): Promise<void>;
}

/** The shortcut that starts this npm installation of VansPod. */
export function shortcutFor(installation: NpmInstallation): ShortcutLink {
  return {
    target: installation.node,
    arguments: `"${path.join(installation.root, "bin", "vanspod.cjs")}" start`,
    icon: path.join(installation.root, "media", "brand-icon.ico"),
    minimized: true,
  };
}

/** True when link starts one of these npm installations: only such a shortcut is VansPod's own. */
function startsOneOf(link: ShortcutLink, installations: Installation[]): boolean {
  return path.basename(link.target).toLowerCase() === "node.exe" && installations.some(item =>
    item.kind === "npm" && shortcutFor(item).arguments.toLowerCase() === link.arguments.trim().toLowerCase());
}

/** The shortcut files that full removal deletes: only those that start a registered npm installation. */
export async function ownedShortcuts(registered: Installation[], files: string[], store: ShortcutStore): Promise<string[]> {
  const owned: string[] = [];
  for (const file of files) {
    const link = await store.read(file);
    if (link && startsOneOf(link, registered)) owned.push(file);
  }
  return owned;
}

/** ADR-0017: create the shortcuts on the first install, and keep the ones that exist up to date. */
export async function syncShortcuts(
  installation: NpmInstallation,
  options: { firstInstall: boolean; registered: Installation[]; files: string[]; store: ShortcutStore },
): Promise<void> {
  for (const file of options.files) {
    const existing = await options.store.read(file);
    const owned = existing ? startsOneOf(existing, [...options.registered, installation]) : options.firstInstall;
    if (owned) await options.store.write(file, shortcutFor(installation));
  }
}

/** Run a Windows PowerShell script; values go in environment variables, so paths need no quoting. */
function powershell(script: string, values: Record<string, string>): Promise<string> {
  const file = path.join(process.env.SystemRoot ?? "C:/Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  // A PSModulePath from PowerShell 7 stops Windows PowerShell from loading its own modules.
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "PSMODULEPATH"));
  Object.assign(env, values);
  const command = `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false); ${script}`;
  return new Promise((resolve, reject) => {
    execFile(file, ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8", env, timeout: 30_000, windowsHide: true },
      (error, stdout) => error ? reject(error) : resolve(stdout.trim()));
  });
}

/** Reads and writes .lnk files with the WScript.Shell COM object. */
export const windowsShortcutStore: ShortcutStore = {
  async read(file) {
    if (!await fs.stat(file).catch(() => undefined)) return undefined;
    const raw = await powershell(
      "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:VANSPOD_LNK); @{ target = $s.TargetPath; arguments = $s.Arguments; icon = $s.IconLocation; style = $s.WindowStyle } | ConvertTo-Json -Compress",
      { VANSPOD_LNK: file });
    const value = JSON.parse(raw) as { target: string; arguments: string; icon: string; style: number };
    return { target: value.target, arguments: value.arguments, icon: value.icon.replace(/,-?\d+$/, ""), minimized: value.style === 7 };
  },
  async write(file, link) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await powershell(
      "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:VANSPOD_LNK); $s.TargetPath = $env:VANSPOD_TARGET; $s.Arguments = $env:VANSPOD_ARGUMENTS; $s.IconLocation = \"$env:VANSPOD_ICON,0\"; $s.WindowStyle = [int]$env:VANSPOD_STYLE; $s.WorkingDirectory = $env:USERPROFILE; $s.Description = 'VansPod'; $s.Save()",
      { VANSPOD_LNK: file, VANSPOD_TARGET: link.target, VANSPOD_ARGUMENTS: link.arguments, VANSPOD_ICON: link.icon, VANSPOD_STYLE: link.minimized ? "7" : "1" });
  },
};

/**
 * Where the VansPod shortcuts go: the desktop and the Start menu.
 * The desktop comes from Windows, so a desktop that OneDrive moved also works. A headless
 * (test) run uses the desktop under USERPROFILE, because Windows ignores a changed USERPROFILE.
 */
export async function shortcutFiles(): Promise<string[]> {
  const home = process.env.USERPROFILE ?? "";
  const desktop = process.env.CLASSROOM_APP_HEADLESS === "1"
    ? path.join(home, "Desktop")
    : await powershell("[Environment]::GetFolderPath('Desktop')", {});
  const programs = path.join(process.env.APPDATA ?? path.join(home, "AppData", "Roaming"), "Microsoft", "Windows", "Start Menu", "Programs");
  if (!desktop) throw new Error("Windows 沒有回傳桌面位置。");
  return [path.join(desktop, "VansPod.lnk"), path.join(programs, "VansPod.lnk")];
}

/** Called by npm postinstall with the registrations from before this install. */
export async function installShortcuts(before: Installation[]): Promise<void> {
  const installation = await detectInstallation();
  if (installation?.kind !== "npm") return;
  const firstInstall = !before.some(item => item.kind === "npm" && item.root.toLowerCase() === installation.root.toLowerCase());
  await syncShortcuts(installation, { firstInstall, registered: before, files: await shortcutFiles(), store: windowsShortcutStore });
}
