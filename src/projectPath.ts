// The path resolver for the Local Tools (ADR 0013, ADR 0016).
// `list_files`, `read_file`, and `write_file` resolve every path here before they touch the disk.
// A path can be anywhere on the computer; a relative path starts at the Project Folder.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Refusal } from "./deviceConnection";

export type LocalPath = {
  ok: true;
  /** The full path on the disk, with links followed as far as the path exists. */
  absolute: string;
  /** For the reply: the path from the Project Folder with "/" ("." for the folder itself) when it is inside, else `absolute`. */
  display: string;
  /** True when the path is in the Project Folder, after links are followed. */
  inside: boolean;
  /** False when nothing exists at the path yet (only with `allowMissing`). */
  exists: boolean;
};

/**
 * The four path forms (ADR 0016): `C:\...`, `C:/...`, Git Bash `/c/...`, and `~/...`.
 * A relative path stays relative, so it starts at the Project Folder.
 */
function expandPath(requested: string): string {
  const home = /^~(?=$|[\\/])/;
  if (home.test(requested)) return path.join(os.homedir(), requested.slice(1));
  if (process.platform === "win32") {
    const gitBash = /^\/([A-Za-z])(?=$|\/)/.exec(requested);
    if (gitBash) return `${gitBash[1]!.toUpperCase()}:/${requested.slice(2)}`;
  }
  return requested;
}

/**
 * Resolves `requested` from the Project Folder, in any of the four path forms, and says whether it is
 * inside the Project Folder after links are followed. It does not refuse a path for being outside.
 * Without `allowMissing`, a path that does not exist is `not_found`.
 */
export async function resolveLocalPath(
  projectFolder: string,
  requested: unknown,
  options: { allowMissing?: boolean } = {},
): Promise<LocalPath | Refusal> {
  if (typeof requested !== "string" || requested.trim() === "") {
    return { ok: false, error: "invalid_arguments", message: "path 必須是路徑文字。相對路徑從專案資料夾開始算。" };
  }
  const root = path.resolve(projectFolder);
  let realRoot: string;
  try { realRoot = await fs.realpath(root); }
  catch { return { ok: false, error: "not_found", message: "VansPod 讀不到專案資料夾，它可能已被移動或刪除。請在 VansPod 重新選擇專案資料夾。" }; }
  const lexical = path.resolve(root, expandPath(requested));
  const real = await realTarget(lexical);
  const isInside = inside(realRoot, real);
  const found = await exists(lexical);
  if (!found && !options.allowMissing) {
    return { ok: false, error: "not_found", message: isInside ? `專案資料夾裡沒有「${requested}」。` : `這台電腦上沒有「${requested}」。` };
  }
  const fromRoot = inside(root, lexical) ? path.relative(root, lexical) : path.relative(realRoot, real);
  const display = isInside ? fromRoot.split(path.sep).join("/") || "." : real;
  return { ok: true, absolute: real, display, inside: isInside, exists: found };
}

export type ProjectPath = {
  ok: true;
  /** The full path on the disk, with links followed as far as the path exists. */
  absolute: string;
  /** The path from the Project Folder with "/", or "." for the Project Folder itself. */
  relative: string;
  /** False when nothing exists at the path yet (only with `allowMissing`). */
  exists: boolean;
};

function inside(folder: string, target: string): boolean {
  const relative = path.relative(folder, target);
  return relative === "" || (relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative));
}

async function exists(target: string): Promise<boolean> {
  try { await fs.lstat(target); return true; } catch { return false; }
}

/** Follows links in the longest part of `target` that exists, then adds the rest unchanged. */
async function realTarget(target: string): Promise<string> {
  const rest: string[] = [];
  let current = target;
  for (;;) {
    try { return path.join(await fs.realpath(current), ...rest.reverse()); }
    catch {
      const parent = path.dirname(current);
      if (parent === current) return target;
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Resolves `requested` like `resolveLocalPath`, and refuses it when it is outside the Project Folder.
 * `save_image` still stays in the Project Folder (its images/ folder).
 */
export async function resolveProjectPath(
  projectFolder: string,
  requested: unknown,
  options: { allowMissing?: boolean } = {},
): Promise<ProjectPath | Refusal> {
  const target = await resolveLocalPath(projectFolder, requested, { allowMissing: true });
  if (!target.ok) return target;
  if (!target.inside) return { ok: false, error: "outside_project_folder", message: `「${String(requested)}」在專案資料夾外面，這個 Local Tool 只能用專案資料夾裡的檔案。` };
  if (!target.exists && !options.allowMissing) return { ok: false, error: "not_found", message: `專案資料夾裡沒有「${String(requested)}」。` };
  return { ok: true, absolute: target.absolute, relative: target.display, exists: target.exists };
}

const SSH_KEY_NAMES = /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/;

/** A secret file by its name: `.env`, `.env.*`, `.dev.vars`, `*.pem`, `*.key`, or an SSH private key. */
export function isSecretFileName(name: string): boolean {
  const lower = path.basename(name).toLowerCase();
  return lower === ".env" || lower.startsWith(".env.") || lower === ".dev.vars"
    || lower.endsWith(".pem") || lower.endsWith(".key") || SSH_KEY_NAMES.test(lower);
}

/** A secret file by its content: a PEM or OpenSSH private key block, whatever the file name is. */
export function hasPrivateKey(text: string): boolean {
  return /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text);
}

export function secretFileRefusal(requested: string): Refusal {
  return { ok: false, error: "secret_file", message: `「${requested}」是機密檔案（例如金鑰或密碼設定），Local Tool 不會讀取它。` };
}
