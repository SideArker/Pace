export type MouseEvent =
  | { kind: "wheel"; delta: -3 | 3; col: number; row: number; shift: boolean; meta: boolean; ctrl: boolean; raw: string }
  | { kind: "press"; button: "left" | "middle" | "right"; col: number; row: number; shift: boolean; meta: boolean; ctrl: boolean; raw: string }
  | { kind: "drag"; button: "left" | "middle" | "right" | "none"; col: number; row: number; shift: boolean; meta: boolean; ctrl: boolean; raw: string }
  | { kind: "release"; button: "left" | "middle" | "right" | "none"; col: number; row: number; shift: boolean; meta: boolean; ctrl: boolean; raw: string }
  | { kind: "other"; col: number; row: number; shift: boolean; meta: boolean; ctrl: boolean; raw: string };

const SGR_MOUSE_RE = /\u001b?\[<(\d+);(\d+);(\d+)([Mm])/g;
export const SGR_MOUSE_ANY_RE = /\u001b?\[<\d+;\d+;\d+[Mm]/;

/** Fullscreen enables SGR click/button-motion/wheel reporting without all-motion hover noise. */
export const FULLSCREEN_MOUSE_ENABLE = "\u001b[?1000h\u001b[?1002h\u001b[?1006h";
/** Managers use SGR click/wheel reporting without button-motion drag noise. */
export const MOUSE_CLICK_WHEEL_ENABLE = "\u001b[?1000h\u001b[?1006h";
export const FULLSCREEN_MOUSE_DISABLE = "\u001b[?1006l\u001b[?1002l\u001b[?1000l";

function decodeButton(bits: number): "left" | "middle" | "right" | "none" {
  switch (bits) {
    case 0: return "left";
    case 1: return "middle";
    case 2: return "right";
    default: return "none";
  }
}

/** Parse one terminal input chunk into structured SGR mouse events (1-based terminal coordinates). */
export function parseSgrMouseEvents(data: string): MouseEvent[] {
  const events: MouseEvent[] = [];
  for (const match of data.matchAll(SGR_MOUSE_RE)) {
    const raw = match[0];
    const cb = Number(match[1]);
    const col = Number(match[2]);
    const row = Number(match[3]);
    const suffix = match[4]!;
    if (!Number.isFinite(cb) || !Number.isFinite(col) || !Number.isFinite(row)) continue;
    const shift = Boolean(cb & 4);
    const meta = Boolean(cb & 8);
    const ctrl = Boolean(cb & 16);
    const motion = Boolean(cb & 32);
    const isWheel = Boolean(cb & 64);
    const button = decodeButton(cb & 3);
    if (isWheel) {
      if (suffix === "M" && (button === "left" || button === "middle")) {
        events.push({ kind: "wheel", delta: button === "left" ? -3 : 3, col, row, shift, meta, ctrl, raw });
      } else {
        events.push({ kind: "other", col, row, shift, meta, ctrl, raw });
      }
      continue;
    }
    if (suffix === "m") {
      events.push({ kind: "release", button, col, row, shift, meta, ctrl, raw });
      continue;
    }
    if (motion) {
      events.push({ kind: "drag", button, col, row, shift, meta, ctrl, raw });
      continue;
    }
    if (button === "left" || button === "middle" || button === "right") {
      events.push({ kind: "press", button, col, row, shift, meta, ctrl, raw });
      continue;
    }
    events.push({ kind: "other", col, row, shift, meta, ctrl, raw });
  }
  return events;
}

/** Strip any complete SGR mouse sequences from keyboard input so they never leak into text fields. */
export function stripSgrMouseSequences(data: string): string {
  return data.replace(SGR_MOUSE_RE, "");
}
