import { createHash } from "node:crypto";
import { extname } from "node:path";

export type AttachmentKind = "image";
export type ImageMimeType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export type ImageAttachment = {
  id: string;
  kind: "image";
  number: number;
  path: string;
  mimeType: ImageMimeType;
  sizeBytes?: number;
  width?: number;
  height?: number;
  missing?: boolean;
  legacy?: boolean;
};

export const MAX_IMAGE_ATTACHMENT_BYTES = 15 * 1024 * 1024;
export const IMAGE_TOKEN_RE = /\[Image #(\d+)\]/g;
export const LEGACY_IMAGE_MARKER_RE = /\[Pace image: ([^\]\n]+\.(?:png|jpe?g|gif|webp))\]/gi;

export function imageExtensionFromBytes(bytes: Uint8Array): "png" | "jpg" | "gif" | "webp" | undefined {
  if (bytes.length >= 8
    && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71
    && bytes[4] === 13 && bytes[5] === 10 && bytes[6] === 26 && bytes[7] === 10) return "png";
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "jpg";
  if (bytes.length >= 6) {
    const sig = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!, bytes[4]!, bytes[5]!);
    if (sig === "GIF87a" || sig === "GIF89a") return "gif";
  }
  if (bytes.length >= 12) {
    const riff = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!);
    const webp = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!);
    if (riff === "RIFF" && webp === "WEBP") return "webp";
  }
  return undefined;
}

export function imageMimeFromExtension(path: string): ImageMimeType | undefined {
  switch (extname(path).toLowerCase()) {
    case ".png": return "image/png";
    case ".jpg":
    case ".jpeg": return "image/jpeg";
    case ".gif": return "image/gif";
    case ".webp": return "image/webp";
    default: return undefined;
  }
}

export function imageMimeFromType(ext: "png" | "jpg" | "gif" | "webp"): ImageMimeType {
  switch (ext) {
    case "png": return "image/png";
    case "jpg": return "image/jpeg";
    case "gif": return "image/gif";
    case "webp": return "image/webp";
  }
}

/** Read image pixel dimensions from PNG, GIF, JPEG, or WebP headers without external dependencies. */
export function imageDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ext = imageExtensionFromBytes(bytes);
  if (ext === "png" && bytes.length >= 24) {
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  if (ext === "gif" && bytes.length >= 10) {
    const width = view.getUint16(6, true);
    const height = view.getUint16(8, true);
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  if (ext === "jpg") {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) { offset += 1; continue; }
      const marker = bytes[offset + 1]!;
      offset += 2;
      if (marker === 0xd8 || marker === 0xd9) continue;
      if (offset + 2 > bytes.length) break;
      const segLength = view.getUint16(offset, false);
      if (segLength < 2 || offset + segLength > bytes.length) break;
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        if (segLength >= 7) {
          const height = view.getUint16(offset + 3, false);
          const width = view.getUint16(offset + 5, false);
          return width > 0 && height > 0 ? { width, height } : undefined;
        }
        break;
      }
      offset += segLength;
    }
    return undefined;
  }
  if (ext === "webp" && bytes.length >= 30) {
    const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    if (chunk === "VP8X" && bytes.length >= 30) {
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    if (chunk === "VP8L" && bytes.length >= 25 && bytes[20] === 0x2f) {
      const b0 = bytes[21]!;
      const b1 = bytes[22]!;
      const b2 = bytes[23]!;
      const b3 = bytes[24]!;
      const width = 1 + (((b1 & 0x3f) << 8) | b0);
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    if (chunk === "VP8 " && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = view.getUint16(26, true) & 0x3fff;
      const height = view.getUint16(28, true) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
  }
  return undefined;
}

export function imageToken(number: number): string {
  return `[Image #${number}]`;
}

export function imageDisplayLabel(
  attachment: Pick<ImageAttachment, "number" | "width" | "height" | "missing">,
): string {
  if (attachment.missing) return `[Image #${attachment.number} · missing]`;
  if (attachment.width && attachment.height) return `[Image #${attachment.number} · ${attachment.width}×${attachment.height}]`;
  return imageToken(attachment.number);
}

export function nextImageNumber(existing: readonly Pick<ImageAttachment, "number">[]): number {
  let max = 0;
  for (const item of existing) {
    if (Number.isInteger(item.number) && item.number > max) max = item.number;
  }
  return max + 1;
}

export function legacyAttachmentId(path: string): string {
  return `img-${createHash("sha256").update(path).digest("hex").slice(0, 8)}`;
}

/** Convert legacy `[Pace image: /abs/path.png]` markers into compact `[Image #N]` tokens without exposing paths. */
export function parseLegacyImageMarkers(
  text: string,
  existing: readonly ImageAttachment[] = [],
): { displayText: string; attachments: ImageAttachment[] } {
  const byPath = new Map<string, ImageAttachment>();
  const ordered: ImageAttachment[] = [];
  for (const item of existing) {
    byPath.set(item.path, item);
    ordered.push(item);
  }
  const displayText = text.replace(LEGACY_IMAGE_MARKER_RE, (_full, rawPath: string) => {
    const cleanPath = rawPath.trim();
    const found = byPath.get(cleanPath);
    if (found) return imageToken(found.number);
    const mimeType = imageMimeFromExtension(cleanPath) ?? "image/png";
    const attachment: ImageAttachment = {
      id: legacyAttachmentId(cleanPath),
      kind: "image",
      number: nextImageNumber(ordered),
      path: cleanPath,
      mimeType,
      legacy: true,
    };
    byPath.set(cleanPath, attachment);
    ordered.push(attachment);
    return imageToken(attachment.number);
  });
  return { displayText, attachments: ordered };
}

/** Strip visual `[Image #N]` placeholder tokens matching attached images from text sent to agents. */
export function stripImageTokensForPrompt(
  text: string,
  attachments: readonly Pick<ImageAttachment, "number">[] = [],
): string {
  if (!attachments.length || !text) return text;
  const numbers = new Set(attachments.map(item => item.number));
  const out: string[] = [];
  for (const line of text.split("\n")) {
    let changed = false;
    const next = line.replace(IMAGE_TOKEN_RE, (match, rawNum: string) => {
      if (!numbers.has(Number(rawNum))) return match;
      changed = true;
      return "";
    });
    if (!changed) {
      out.push(line);
      continue;
    }
    const cleaned = next.replace(/[ \t]{2,}/g, " ").trim();
    if (cleaned) out.push(cleaned);
  }
  return out.join("\n").replace(/^(?:[ \t]*\n)+/, "").replace(/\n{3,}/g, "\n\n").trim();
}

/** Guarantee local attachment filesystem paths never appear in normal user-facing display text. */
export function stripImagePathsForDisplay(
  text: string,
  attachments: readonly ImageAttachment[] = [],
): string {
  let result = parseLegacyImageMarkers(text, attachments).displayText;
  for (const att of attachments) {
    if (att.path && result.includes(att.path)) {
      result = result.split(att.path).join(imageToken(att.number));
    }
  }
  return result;
}

export function validImageAttachment(value: unknown): value is ImageAttachment {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Partial<ImageAttachment>;
  return typeof item.id === "string" && item.id.length > 0 && item.id.length <= 128
    && item.kind === "image"
    && typeof item.number === "number" && Number.isInteger(item.number) && item.number > 0
    && typeof item.path === "string" && item.path.length > 0
    && (item.mimeType === "image/png" || item.mimeType === "image/jpeg" || item.mimeType === "image/gif" || item.mimeType === "image/webp")
    && (item.sizeBytes === undefined || (typeof item.sizeBytes === "number" && Number.isFinite(item.sizeBytes) && item.sizeBytes >= 0))
    && (item.width === undefined || (typeof item.width === "number" && Number.isInteger(item.width) && item.width > 0))
    && (item.height === undefined || (typeof item.height === "number" && Number.isInteger(item.height) && item.height > 0))
    && (item.missing === undefined || typeof item.missing === "boolean")
    && (item.legacy === undefined || typeof item.legacy === "boolean");
}

export function formatAttachmentSummary(attachments?: readonly ImageAttachment[]): string {
  if (!attachments?.length) return "";
  return attachments.map(item => imageToken(item.number)).join(" ");
}

export function sameAttachmentIdentity(
  left?: readonly Pick<ImageAttachment, "id" | "path">[],
  right?: readonly Pick<ImageAttachment, "id" | "path">[],
): boolean {
  const a = left ?? [];
  const b = right ?? [];
  if (a.length !== b.length) return false;
  return a.every((item, index) => item.id === b[index]!.id && item.path === b[index]!.path);
}

export function samePromptRequest(
  left: { prompt: string; intent?: string; attachments?: readonly Pick<ImageAttachment, "id" | "path">[] },
  right: { prompt: string; intent?: string; attachments?: readonly Pick<ImageAttachment, "id" | "path">[] },
): boolean {
  return left.prompt === right.prompt
    && left.intent === right.intent
    && sameAttachmentIdentity(left.attachments, right.attachments);
}
