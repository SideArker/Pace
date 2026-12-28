import type { ImageMimeType } from "../shared/attachments.js";

export type TerminalGraphicsProtocol = "kitty" | "iterm2" | "none";

export type TerminalGraphicsSupport = {
  protocol: TerminalGraphicsProtocol;
  reason?: string;
};

const KITTY_CHUNK_SIZE = 4096;
let nextGraphicsImageId = 1;
const activeGraphicsIds = new Set<number>();

/**
 * Detect whether the current terminal explicitly supports a verified inline image protocol.
 * Multiplexers (tmux/screen), non-TTY streams, dumb terminals, and `mode="text"` always fall back to text.
 */
export function detectTerminalGraphics(options?: {
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
  mode?: "auto" | "text";
}): TerminalGraphicsSupport {
  if (options?.mode === "text") {
    return { protocol: "none", reason: "Image previews set to text only." };
  }
  const env = options?.env ?? process.env;
  const isTTY = options?.isTTY ?? Boolean(process.stdout.isTTY);
  if (!isTTY) {
    return { protocol: "none", reason: "Output is not an interactive TTY." };
  }
  if (env.TERM === "dumb") {
    return { protocol: "none", reason: "Terminal does not support graphics (TERM=dumb)." };
  }
  if (env.TMUX || env.STY) {
    return { protocol: "none", reason: "Multiplexer detected; using text fallback to avoid corrupted escape output." };
  }
  if (env.KITTY_WINDOW_ID || env.TERM === "xterm-kitty" || /^(?:WezTerm|ghostty)$/i.test(env.TERM_PROGRAM ?? "")) {
    return { protocol: "kitty" };
  }
  if (/^iTerm\.app$/i.test(env.TERM_PROGRAM ?? "")) {
    return { protocol: "iterm2" };
  }
  return { protocol: "none", reason: "Terminal does not advertise a supported inline image protocol." };
}

/** Return which concrete image protocol can encode `mimeType` on this terminal (if any). */
export function selectImageRenderProtocol(
  support: TerminalGraphicsSupport,
  mimeType: ImageMimeType,
  env: NodeJS.ProcessEnv = process.env,
): TerminalGraphicsProtocol {
  if (support.protocol === "none") return "none";
  if (support.protocol === "kitty") {
    if (mimeType === "image/png") return "kitty";
    // WezTerm accepts both Kitty and iTerm2 inline image protocols.
    if (/^WezTerm$/i.test(env.TERM_PROGRAM ?? "")) return "iterm2";
    return "none";
  }
  return "iterm2";
}

export function allocateGraphicsImageId(): number {
  const id = nextGraphicsImageId++;
  if (nextGraphicsImageId > 0x7fffffff) nextGraphicsImageId = 1;
  activeGraphicsIds.add(id);
  return id;
}

export function releaseGraphicsImageId(id: number): void {
  activeGraphicsIds.delete(id);
}

/** Encode a PNG buffer as a direct Kitty graphics placement (chunked at 4096 base64 chars). */
export function encodeKittyImage(
  pngBytes: Buffer,
  options: { id: number; cols: number; rows: number },
): string {
  const encoded = pngBytes.toString("base64");
  const cols = Math.max(1, Math.round(options.cols));
  const rows = Math.max(1, Math.round(options.rows));
  const id = Math.max(1, Math.trunc(options.id));
  if (encoded.length <= KITTY_CHUNK_SIZE) {
    return `\u001b_Ga=T,f=100,t=d,i=${id},c=${cols},r=${rows},q=2;${encoded}\u001b\\`;
  }
  const chunks: string[] = [];
  for (let offset = 0; offset < encoded.length; offset += KITTY_CHUNK_SIZE) {
    const slice = encoded.slice(offset, offset + KITTY_CHUNK_SIZE);
    const more = offset + KITTY_CHUNK_SIZE < encoded.length ? 1 : 0;
    if (offset === 0) {
      chunks.push(`\u001b_Ga=T,f=100,t=d,i=${id},c=${cols},r=${rows},q=2,m=${more};${slice}\u001b\\`);
    } else {
      chunks.push(`\u001b_Gm=${more};${slice}\u001b\\`);
    }
  }
  return chunks.join("");
}

/** Delete a specific Kitty image ID, or all active Kitty images when `id` is omitted. */
export function encodeKittyDelete(id?: number): string {
  if (id === undefined) return "\u001b_Ga=d,d=a,q=2\u001b\\";
  return `\u001b_Ga=d,d=i,i=${Math.max(1, Math.trunc(id))},q=2\u001b\\`;
}

/** Encode an image buffer using iTerm2 OSC 1337 inline image protocol. */
export function encodeIterm2Image(
  bytes: Buffer,
  options: { cols: number; rows: number },
): string {
  const cols = Math.max(1, Math.round(options.cols));
  const rows = Math.max(1, Math.round(options.rows));
  return `\u001b]1337;File=inline=1;width=${cols};height=${rows};preserveAspectRatio=1:${bytes.toString("base64")}\u0007`;
}

/** Remove all active Kitty graphics placements previously emitted during this process. */
export function cleanupTerminalGraphics(write?: (sequence: string) => void): void {
  if (!activeGraphicsIds.size) return;
  activeGraphicsIds.clear();
  const seq = encodeKittyDelete();
  if (write) write(seq);
  else if (process.stdout.isTTY) process.stdout.write(seq);
}

/** Build a cursor-saved absolute placement sequence (1-based terminal row/col) for fullscreen previews. */
export function wrapPositionedGraphic(sequence: string, row: number, col: number): string {
  const safeRow = Math.max(1, Math.trunc(row));
  const safeCol = Math.max(1, Math.trunc(col));
  return `\u001b7\u001b[${safeRow};${safeCol}H${sequence}\u001b8`;
}
