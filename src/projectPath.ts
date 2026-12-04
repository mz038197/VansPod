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
  /** True when the path is in the Project Folder, after links are followed as far as the path exists. */
  inside: boolean;
  /** False when nothing exists at the path. */
  exists: boolean;
};

/**
 * Expands the two path forms that Node.js does not know (ADR 0016): `~/...` and, on Windows, Git Bash `/c/...`.
 * `C:\...` and `C:/...` need nothing. A relative path stays relative, so it starts at the Project Folder.
 * The Secret File check uses this expansion too.
 */
export function expandPath(requested: string): string {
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
 * inside the Project Folder. It follows links as far as the path exists; the rest is lexical.
 * It does not refuse a path that is outside or that does not exist, so a tool can ask the student first.
 */
export async function resolveLocalPath(projectFolder: string, requested: unknown): Promise<LocalPath | Refusal> {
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
  const fromRoot = inside(root, lexical) ? path.relative(root, lexical) : path.relative(realRoot, real);
  const display = isInside ? fromRoot.split(path.sep).join("/") || "." : real;
  return { ok: true, absolute: real, display, inside: isInside, exists: await exists(lexical) };
}

/** The reply for a path where nothing exists. */
export function notFoundRefusal(target: LocalPath): Refusal {
  return { ok: false, error: "not_found", message: target.inside ? `專案資料夾裡沒有「${target.display}」。` : `這台電腦上沒有「${target.display}」。` };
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
 * Without `allowMissing`, a path that does not exist is `not_found`.
 */
export async function resolveProjectPath(
  projectFolder: string,
  requested: unknown,
  options: { allowMissing?: boolean } = {},
): Promise<ProjectPath | Refusal> {
  const target = await resolveLocalPath(projectFolder, requested);
  if (!target.ok) return target;
  if (!target.inside) return { ok: false, error: "outside_project_folder", message: `「${String(requested)}」在專案資料夾外面，這個 Local Tool 只能用專案資料夾裡的檔案。` };
  if (!target.exists && !options.allowMissing) return { ok: false, error: "not_found", message: `專案資料夾裡沒有「${String(requested)}」。` };
  return { ok: true, absolute: target.absolute, relative: target.display, exists: target.exists };
}
