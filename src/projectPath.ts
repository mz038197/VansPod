// The Project Folder boundary for the Local Tools (ADR 0013).
// `list_files`, `read_file`, and `write_file` resolve every path here before they touch the disk.
import fs from "node:fs/promises";
import path from "node:path";
import type { LocalToolReply } from "./deviceConnection";

type Refusal = Extract<LocalToolReply, { ok: false }>;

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
 * Resolves `requested` (relative to the Project Folder) and refuses it when it resolves outside,
 * through `..`, an absolute path, or a link. Without `allowMissing`, a path that does not exist is `not_found`.
 */
export async function resolveProjectPath(
  projectFolder: string,
  requested: unknown,
  options: { allowMissing?: boolean } = {},
): Promise<ProjectPath | Refusal> {
  if (typeof requested !== "string" || requested.trim() === "") {
    return { ok: false, error: "invalid_arguments", message: "path 必須是專案資料夾裡的相對路徑文字。" };
  }
  const outside: Refusal = { ok: false, error: "outside_project_folder", message: `「${requested}」在專案資料夾外面，Local Tool 只能用專案資料夾裡的檔案。` };
  const root = path.resolve(projectFolder);
  const lexical = path.resolve(root, requested);
  if (!inside(root, lexical)) return outside;
  let realRoot: string;
  try { realRoot = await fs.realpath(root); }
  catch { return { ok: false, error: "not_found", message: "VansPod 讀不到專案資料夾，它可能已被移動或刪除。請在 VansPod 重新選擇專案資料夾。" }; }
  const real = await realTarget(lexical);
  if (!inside(realRoot, real)) return outside;
  const found = await exists(lexical);
  if (!found && !options.allowMissing) return { ok: false, error: "not_found", message: `專案資料夾裡沒有「${requested}」。` };
  const relative = path.relative(root, lexical).split(path.sep).join("/") || ".";
  return { ok: true, absolute: real, relative, exists: found };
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
