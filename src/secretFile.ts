// The one Secret File definition for every Local Tool (ADR 0014, ADR 0016).
// A Secret File is a single file (`.env`, a private key, `.git-credentials`) or any file in a folder
// that is wholly secret (`~/.ssh/`, the GitHub CLI config folder, the Chrome and Edge user data
// folders, the VansPod folders). The check matches text, so it catches only clear cases.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Refusal } from "./deviceConnection";

const SSH_KEY_NAMES = /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/;

/** A secret file by its name: `.env`, `.env.*`, `.dev.vars`, `*.pem`, `*.key`, an SSH private key, or `.git-credentials`. */
export function isSecretFileName(name: string): boolean {
  const lower = path.basename(name).toLowerCase();
  return lower === ".env" || lower.startsWith(".env.") || lower === ".dev.vars" || lower === ".git-credentials"
    || lower.endsWith(".pem") || lower.endsWith(".key") || SSH_KEY_NAMES.test(lower);
}

/** A secret file by its content: a PEM or OpenSSH private key block, whatever the file name is. */
export function hasPrivateKey(text: string): boolean {
  return /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text);
}

const roaming = () => process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
const local = () => process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");

/** The folders that are wholly secret on this computer, read from the environment at each call. */
function secretFolders(): string[] {
  const home = os.homedir();
  const folders = [
    path.join(home, ".ssh"),
    path.join(roaming(), "GitHub CLI"),
    path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "gh"),
    path.join(local(), "Google", "Chrome", "User Data"),
    path.join(local(), "Microsoft", "Edge", "User Data"),
    path.join(home, ".vanspod"),
    path.join(local(), "VansPod"),
  ];
  if (process.env.GH_CONFIG_DIR) folders.push(process.env.GH_CONFIG_DIR);
  // A temp or home folder can have a short or linked form; the Local Tools compare the real path.
  const real = folders.flatMap(folder => { try { return [fs.realpathSync.native(folder)]; } catch { return []; } });
  return [...folders, ...real].map(comparable);
}

/** A path in one form for text comparison: "/" between parts, no "/" at the end, lower case on Windows. */
function comparable(text: string): string {
  const slashed = text.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? slashed.toLowerCase() : slashed;
}

// The folder names that are secret wherever they are, as "/"-joined parts in lower case.
const SECRET_FOLDER_PARTS = [".ssh", ".vanspod", "github cli", ".config/gh", "google/chrome/user data", "microsoft/edge/user data", "appdata/local/vanspod"];

/**
 * Expands the home folder and app-data forms that a Remote Agent can write: `~`, `$HOME`, `${HOME}`,
 * `%USERPROFILE%`, `$APPDATA`, `%APPDATA%`, `$LOCALAPPDATA`, `%LOCALAPPDATA%`, and Git Bash `/c/`.
 */
function expandText(text: string): string {
  const home = os.homedir();
  return text
    .replace(/^~(?=$|[\\/])/, home)
    .replace(/^(\$HOME|\$\{HOME\}|\$USERPROFILE|%USERPROFILE%)(?=$|[\\/])/i, home)
    .replace(/^(\$APPDATA|\$\{APPDATA\}|%APPDATA%)(?=$|[\\/])/i, roaming())
    .replace(/^(\$LOCALAPPDATA|\$\{LOCALAPPDATA\}|%LOCALAPPDATA%)(?=$|[\\/])/i, local())
    .replace(/^\/([A-Za-z])(?=$|\/)/, (_, drive: string) => process.platform === "win32" ? `${drive.toUpperCase()}:` : `/${drive}`);
}

/** True when the path text is in a folder that is wholly secret, or is that folder. It does not check the file name. */
export function isInSecretFolder(pathText: string): boolean {
  const target = comparable(expandText(pathText));
  if (secretFolders().some(folder => target === folder || target.startsWith(`${folder}/`))) return true;
  const padded = `/${target.toLowerCase()}/`;
  return SECRET_FOLDER_PARTS.some(part => padded.includes(`/${part}/`));
}

/**
 * The Secret File check by path, for every Local Tool: a secret file name, or a path in a folder
 * that is wholly secret. `pathText` can be a full path, a relative path, or a path with `~`.
 */
export function isSecretPath(pathText: string): boolean {
  return isSecretFileName(pathText) || isInSecretFolder(pathText);
}

/** True when a `bash` command names a Secret File. The command can name a folder with spaces in it. */
export function commandNamesSecretFile(command: string, words: string[]): boolean {
  if (words.some(isSecretPath)) return true;
  const text = ` ${command.replace(/\\/g, "/").toLowerCase()} `;
  return /github cli|(chrome|edge)\/user data/.test(text);
}

export function secretFileRefusal(requested: string): Refusal {
  return { ok: false, error: "secret_file", message: `「${requested}」是機密檔案（例如金鑰或密碼設定），Local Tool 不會讀取它。` };
}

export function secretFolderRefusal(requested: string): Refusal {
  return { ok: false, error: "secret_file", message: `「${requested}」是整個算機密的資料夾（例如金鑰或登入資料），裡面都是機密檔案，list_files 不會列出它。` };
}
