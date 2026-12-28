import stringWidth from "string-width";
import type { ThemePalette } from "../../shared/colors.js";
import { createHighlightState, highlightCodeLine } from "./code-highlight.js";

export type CodeBlockRun = { text: string; color?: keyof ThemePalette };
export type CodeBlockRow = {
  runs: CodeBlockRun[];
  codeBlock: true;
  /** Plain code text for this visual row without the 2-space display gutter. */
  rawText?: string;
  gutterWidth?: number;
  hardBreak?: boolean;
  visualPad?: boolean;
};

export type CodeFence = { marker: string; lang: string };

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function matchCodeFence(line: string): CodeFence | undefined {
  const match = FENCE_OPEN_RE.exec(line);
  if (!match) return undefined;
  return { marker: match[1]!, lang: match[2]!.trim() };
}

export function isCodeFenceClose(line: string, marker: string): boolean {
  return new RegExp(`^ {0,3}${marker[0]}{${marker.length},}\\s*$`).test(line);
}

/** Build theme-agnostic fenced code rows with 2-space indent, grapheme-safe wrapping, and vertical breathing room. */
export function codeBlockRows(lines: readonly string[], lang: string, width: number): CodeBlockRow[] {
  const rows: CodeBlockRow[] = [];
  const highlightState = createHighlightState();
  const room = Math.max(1, width - 2);

  const pushCodeLine = (text: string) => {
    const tokens = highlightCodeLine(text, lang, highlightState);
    let current: CodeBlockRun[] = [{ text: "  " }];
    let rawChunk = "";
    let used = 0;

    const append = (chunk: string, color: keyof ThemePalette | undefined) => {
      const last = current.at(-1);
      if (current.length > 1 && last && last.color === color) last.text += chunk;
      else current.push({ text: chunk, color });
      rawChunk += chunk;
    };

    for (const token of tokens) {
      for (const { segment } of graphemeSegmenter.segment(token.text)) {
        const size = stringWidth(segment);
        if (used && used + size > room) {
          rows.push({ runs: current, codeBlock: true, rawText: rawChunk, gutterWidth: 2, hardBreak: false });
          current = [{ text: "  " }];
          rawChunk = "";
          used = 0;
        }
        append(segment, token.color);
        used += size;
      }
    }

    if (current.length === 1) current.push({ text: " " });
    rows.push({ runs: current, codeBlock: true, rawText: rawChunk, gutterWidth: 2, hardBreak: true });
  };

  rows.push({ runs: [{ text: " " }], codeBlock: true, rawText: "", gutterWidth: 0, hardBreak: true, visualPad: true });
  if (lines.length === 0) pushCodeLine("");
  else for (const line of lines) pushCodeLine(line);
  rows.push({ runs: [{ text: " " }], codeBlock: true, rawText: "", gutterWidth: 0, hardBreak: true, visualPad: true });
  return rows;
}
