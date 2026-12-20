// The one Secret File definition for every Local Tool (ADR 0014, ADR 0016).
// A Secret File is a single file (`.env`, a private key, `.git-credentials`) or any file in a folder
// that is wholly secret. These folders are the real ones of this computer: `~/.ssh/`, the GitHub CLI
// config folder, the Chrome and Edge user data folders, and the VansPod data folders. A folder with
// the same name in another place is a normal folder. The check matches text, so it catches only clear cases.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Refusal } from "./deviceConnection";
import { expandPath } from "./projectPath";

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

/** True when a result for the Agent holds a private key, also when its cut output has only the end of the key. */
export function resultHasPrivateKey(result: unknown): boolean {
  return /-----(BEGIN|END) [A-Z0-9 ]*PRIVATE KEY-----/.test(JSON.stringify(result));
}

const roaming = () => process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
const local = () => process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");

/** The one list of the folders that are wholly secret on this computer. It reads the environment at each call. */
function whollySecretFolders(): string[] {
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
  return [...folders, ...folders.map(realPrefix)].map(comparable);
}

/** Follows links in the longest part of `folder` that exists, then adds the rest unchanged. */
function realPrefix(folder: string): string {
  const rest: string[] = [];
  let current = folder;
  for (;;) {
    try { return path.join(fs.realpathSync.native(current), ...rest.reverse()); }
    catch {
      const parent = path.dirname(current);
      if (parent === current) return folder;
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

/** A path in one form for text comparison: "/" between parts, no "/" at the end, lower case on Windows. */
function comparable(text: string): string {
  const slashed = path.resolve(text).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? slashed.toLowerCase() : slashed;
}

/**
 * True when `pathText` is a folder that is wholly secret, or is in one. It does not check the file name.
 * `pathText` can use `~` or Git Bash `/c/`. A relative path is never in one: it starts at the Project Folder.
 */
export function isInWhollySecretFolder(pathText: string): boolean {
  const expanded = expandPath(pathText);
  if (!path.isAbsolute(expanded)) return false;
  const target = comparable(expanded);
  return whollySecretFolders().some(folder => target === folder || target.startsWith(`${folder}/`));
}

/**
 * The Secret File check by path, for every Local Tool: a secret file name, or a path in a folder
 * that is wholly secret. `pathText` can be a full path, a relative path, or a path with `~`.
 */
export function isSecretPath(pathText: string): boolean {
  return isSecretFileName(pathText) || isInWhollySecretFolder(pathText);
}

/**
 * Expands the home folder and app-data names that a `bash` command can use: `$HOME`, `${HOME}`,
 * `$USERPROFILE`, `%USERPROFILE%`, `$APPDATA`, `%APPDATA%`, `$LOCALAPPDATA`, `%LOCALAPPDATA%`.
 * `expandPath` then expands `~` and Git Bash `/c/`.
 */
function expandShellPath(word: string): string {
  const home = os.homedir();
  return expandPath(word
    .replace(/^(\$HOME|\$\{HOME\}|\$USERPROFILE|\$\{USERPROFILE\}|%USERPROFILE%)(?=$|[\\/])/i, home)
    .replace(/^(\$APPDATA|\$\{APPDATA\}|%APPDATA%)(?=$|[\\/])/i, roaming())
    .replace(/^(\$LOCALAPPDATA|\$\{LOCALAPPDATA\}|%LOCALAPPDATA%)(?=$|[\\/])/i, local()));
}

/**
 * The words of a command that can be a path: the words split at spaces, quotes and shell punctuation,
 * the text in each pair of quotes, and a word with `\ ` in it. So a path can have spaces in it.
 */
function pathWords(command: string): string[] {
  const words = command.split(/[\s'"`=<>|;&()]+/).filter(Boolean);
  const quoted = [...command.matchAll(/"([^"]+)"|'([^']+)'/g)].map(match => match[1] ?? match[2]!);
  const escaped = [...command.matchAll(/(?:\\ |[^\s'"`=<>|;&()])+/g)].map(match => match[0]).filter(word => word.includes("\\ ")).map(word => word.replace(/\\ /g, " "));
  return [...words, ...quoted, ...escaped];
}

/**
 * True when a `bash` command names a Secret File: a word with a secret file name, or a path word
 * (`~/...`, `$HOME/...`, `%APPDATA%\...`, a full path, or `/c/...`) in a folder that is wholly secret.
 */
export function commandNamesSecretFile(command: string): boolean {
  return pathWords(command).some(word => isSecretFileName(word) || isInWhollySecretFolder(expandShellPath(word)));
}

/** What the student sees in place of the content of a Secret File. */
export const SECRET_CONTENT_HIDDEN = "這是機密檔案，不顯示內容";

export function secretFileRefusal(requested: string): Refusal {
  return { ok: false, error: "secret_file", message: `「${requested}」是機密檔案（例如金鑰或密碼設定），Local Tool 不會讀取它。` };
}

export function whollySecretFolderRefusal(requested: string): Refusal {
  return { ok: false, error: "secret_file", message: `「${requested}」是整個算機密的資料夾（例如金鑰或登入資料），裡面都是機密檔案，list_files 不會列出它。` };
}
