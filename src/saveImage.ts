// `save_image`: saves a generated image under `images/` in the Project Folder (ADR 0013).
// The Device-side contract is "save_image" in vans-mcp-server docs/device-relay-protocol.md.
import fs from "node:fs/promises";
import path from "node:path";
import type { LocalToolReply } from "./deviceConnection";
import { askApproval } from "./localToolApproval";
import type { ToolContext } from "./localTools";
import { resolveProjectPath } from "./projectPath";

const IMAGE_FOLDER = "images";
const NOT_SAVED = "沒有儲存圖片";
const EXTENSIONS: Record<string, string[]> = {
  "image/png": [".png"],
  "image/jpeg": [".jpg", ".jpeg"],
  "image/webp": [".webp"],
  "image/gif": [".gif"],
};
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
// Characters that Windows does not allow in a file name, and control characters.
const BAD_NAME_CHARS = /[<>:"|?*\u0000-\u001f]/g;

function invalid(message: string): LocalToolReply {
  return { ok: false, error: "invalid_arguments", message };
}

/** Only the base name, safe for Windows, with an extension that matches `mimeType`. */
function imageFileName(suggested: unknown, mimeType: string): string {
  const extensions = EXTENSIONS[mimeType]!;
  const base = typeof suggested === "string" ? suggested.split(/[\\/]/).pop()! : "";
  let name = base.replace(BAD_NAME_CHARS, "").replace(/^[.\s]+|[.\s]+$/g, "");
  if (!name) name = "image";
  if (!extensions.includes(path.extname(name).toLowerCase())) name += extensions[0];
  return name;
}

/** Width x height from the image header, or undefined when the header is not known. */
function dimensions(bytes: Buffer, mimeType: string): [number, number] | undefined {
  if (mimeType === "image/png" && bytes.length >= 24) return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  if (mimeType === "image/gif" && bytes.length >= 10) return [bytes.readUInt16LE(6), bytes.readUInt16LE(8)];
  if (mimeType === "image/jpeg") {
    // Walk the segments to the first start-of-frame marker (SOF0-SOF15, without DHT, JPG, DAC).
    let at = 2;
    while (at + 9 <= bytes.length && bytes[at] === 0xff) {
      const marker = bytes[at + 1]!;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return [bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5)];
      }
      at += 2 + bytes.readUInt16BE(at + 2);
    }
  }
  return undefined;
}

function approvalBody(bytes: Buffer, mimeType: string): string {
  const size = dimensions(bytes, mimeType);
  const lines = [`類型：${mimeType}`, `大小：${bytes.length.toLocaleString("en-US")} 位元組`];
  if (size) lines.splice(1, 0, `尺寸：${size[0]} × ${size[1]} 像素`);
  return lines.join("\n");
}

/** The name in `images/` with "-2", "-3", ... before the extension when the name is taken. */
function candidate(name: string, count: number): string {
  if (count === 1) return name;
  const extension = path.extname(name);
  return `${name.slice(0, name.length - extension.length)}-${count}${extension}`;
}

/**
 * A saved image for the 遠端 Agent page, read from the disk. Only an image file under `images/`
 * in the Project Folder; anything else, or a file that is gone, is undefined.
 */
export async function readProjectImage(projectFolder: string | undefined, requested: string): Promise<{ bytes: Buffer; mimeType: string } | undefined> {
  if (!projectFolder) return undefined;
  const target = await resolveProjectPath(projectFolder, requested);
  if (!target.ok || !target.relative.startsWith(`${IMAGE_FOLDER}/`)) return undefined;
  const extension = path.extname(target.relative).toLowerCase();
  const mimeType = Object.keys(EXTENSIONS).find(type => EXTENSIONS[type]!.includes(extension));
  if (!mimeType) return undefined;
  try {
    if (!(await fs.stat(target.absolute)).isFile()) return undefined;
    return { bytes: await fs.readFile(target.absolute), mimeType };
  } catch { return undefined; }
}

export async function saveImage(projectFolder: string, args: Record<string, unknown>, signal: AbortSignal, context: ToolContext): Promise<LocalToolReply> {
  const mimeType = args.mime_type;
  if (typeof mimeType !== "string" || !Object.hasOwn(EXTENSIONS, mimeType)) {
    return invalid("mime_type 必須是 image/png、image/jpeg、image/webp 或 image/gif。");
  }
  const data = typeof args.data === "string" ? args.data.replace(/\s/g, "") : "";
  if (!data || data.length % 4 === 1 || !BASE64.test(data)) return invalid("data 必須是圖片內容的 base64 文字。");
  const bytes = Buffer.from(data, "base64");
  if (bytes.length === 0) return invalid("data 必須是圖片內容的 base64 文字。");
  const name = imageFileName(args.file_name, mimeType);

  const refusal = await askApproval(context.approver, {
    tool: "save_image",
    title: `儲存圖片 ${IMAGE_FOLDER}/${name}`,
    target: `${IMAGE_FOLDER}/${name}`,
    body: approvalBody(bytes, mimeType),
    folder: projectFolder,
  }, signal, NOT_SAVED);
  if (refusal) return refusal;

  for (let count = 1; count <= 1000; count++) {
    // Resolve each time: `images` may be a link out of the Project Folder, or may change while the student decided.
    const target = await resolveProjectPath(projectFolder, `${IMAGE_FOLDER}/${candidate(name, count)}`, { allowMissing: true });
    if (!target.ok) return target;
    if (target.exists) continue;
    try {
      await fs.mkdir(path.dirname(target.absolute), { recursive: true });
      // "wx" fails when the file exists, so a file made in the meantime is never overwritten.
      await fs.writeFile(target.absolute, bytes, { flag: "wx" });
      context.call.target(target.relative);
      return { ok: true, result: { path: target.relative } };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      return { ok: false, error: "failed", message: `無法儲存「${target.relative}」：${error instanceof Error ? error.message : "原因不明"}。` };
    }
  }
  return { ok: false, error: "failed", message: `${IMAGE_FOLDER}/ 裡同名的圖片太多，${NOT_SAVED}。` };
}
