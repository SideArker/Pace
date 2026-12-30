import { stripVTControlCharacters } from "node:util";
import stringWidth from "string-width";
import { formatAttachmentSummary } from "../../shared/attachments.js";
import { parseArtifactLineFallback } from "../../core/system/artifacts.js";
import { terminalLinkTarget } from "../../core/system/links.js";
import { wrapDisplayText } from "../../components/display-wrap.js";
import { markdownRows, trimBlankLines, type MarkdownRow } from "../../components/TranscriptMarkdown.js";
import {
  formatAcpContentSummary,
  formatActivityTitle,
  isQuestionTranscriptLine,
  MAX_VISIBLE_COMPLETED_ACTIONS,
  questionDisplayLines,
  type MeasuredBlock,
  type TranscriptBlock,
} from "./transcript-projection.js";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export type SelectableRow = {
  blockKey: string;
  blockRow: number;
  /** Decorative leading prefix (role label, gutter, indent) shown visually but omitted from copied text. */
  prefix: string;
  /** Clean text mapped to display columns after `gutterWidth`. */
  content: string;
  /** Exact display prefix rendered for selection overlay rows so layout columns align cleanly. */
  displayPrefix: string;
  gutterWidth: number;
  hardBreak: boolean;
  wrapSpace?: boolean;
  visualPad?: boolean;
};

export type SelectionPoint = {
  blockKey: string;
  blockRow: number;
  /** 0-based display column inside `content` (aligned to grapheme boundaries). */
  col: number;
};

export type TranscriptSelection = {
  anchor: SelectionPoint;
  focus: SelectionPoint;
};

export type NormalizedSelection = {
  start: SelectionPoint;
  end: SelectionPoint;
  startBlockIndex: number;
  endBlockIndex: number;
};

import {
  sameBlockSelection,
  selectionSpanForRow,
  sliceGraphemesByColumns,
  type BlockSelection,
  type RowSelectionSpan,
} from "./selection-range.js";
export { sameBlockSelection, selectionSpanForRow, sliceGraphemesByColumns, type BlockSelection, type RowSelectionSpan };

export function blockSelectionFor(
  selectionView: { order: ReadonlyMap<string, number>; norm: NormalizedSelection } | undefined,
  blockKey: string,
): BlockSelection | undefined {
  if (!selectionView) return undefined;
  const blockIndex = selectionView.order.get(blockKey);
  if (
    blockIndex === undefined ||
    blockIndex < selectionView.norm.startBlockIndex ||
    blockIndex > selectionView.norm.endBlockIndex
  ) {
    return undefined;
  }
  return {
    blockIndex,
    startBlockIndex: selectionView.norm.startBlockIndex,
    endBlockIndex: selectionView.norm.endBlockIndex,
    startRow: selectionView.norm.start.blockRow,
    startCol: selectionView.norm.start.col,
    endRow: selectionView.norm.end.blockRow,
    endCol: selectionView.norm.end.col,
  };
}

export type SelectionSnapshotEnv = {
  sessionKey?: string;
  width: number;
  activitySpacingRows?: number;
  outputsExpanded: boolean;
  expandAllGroups?: boolean;
  options: SelectableOptions;
};

export type SelectionSnapshot = {
  sessionKey?: string;
  width: number;
  activitySpacingRows?: number;
  outputsExpanded: boolean;
  expandAllGroups?: boolean;
  /** Contiguous keys and content signatures from startBlockIndex through endBlockIndex. */
  blocks: readonly { key: string; signature: string }[];
};

export function blockSelectionSignature(
  block: TranscriptBlock,
  options: SelectableOptions = {},
): string {
  if (block.kind === "header") return "header";
  if (block.kind === "activity-group") {
    const items = block.visibleItems.map(item => [
      item.key,
      item.line.sourceId ?? "",
      item.line.text,
      item.line.activity?.category ?? "",
      item.line.activity?.completed ? "1" : "0",
      item.line.activity?.outcome ?? "",
      item.line.activity?.detail ?? "",
      options.expandedActionKeys?.has(item.key) ? "1" : "0",
    ].join("\x1f")).join("\x1e");
    return `activity-group\x1f${block.expanded ? 1 : 0}\x1f${block.afterMessage ? 1 : 0}\x1f${block.hiddenCount}\x1f${block.items.length}\x1f${items}`;
  }
  const line = block.line;
  const attachments = line.attachments
    ?.map(a => `${a.id}:${a.number}:${a.width ?? ""}:${a.height ?? ""}:${a.missing ? 1 : 0}`)
    .join(",") ?? "";
  const artifact = line.artifact
    ? `${line.artifact.reference}:${line.artifact.id ?? ""}:${line.artifact.name}:${line.artifact.status}`
    : "";
  return [
    "entry",
    block.key,
    line.role,
    formatAcpContentSummary(line),
    line.detail ?? "",
    line.spaceBefore ? "1" : "0",
    options.expandedActionKeys?.has(block.key) ? "1" : "0",
    attachments,
    artifact,
  ].join("\x1f");
}

export function captureSelectionSnapshot(
  blocks: readonly TranscriptBlock[],
  blockOrder: ReadonlyMap<string, number>,
  selection: TranscriptSelection,
  env: SelectionSnapshotEnv,
): SelectionSnapshot | undefined {
  const norm = normalizeSelection(selection, blockOrder);
  if (!norm) return undefined;
  const spanned: { key: string; signature: string }[] = [];
  for (let i = norm.startBlockIndex; i <= norm.endBlockIndex; i += 1) {
    const block = blocks[i];
    if (!block) return undefined;
    spanned.push({ key: block.key, signature: blockSelectionSignature(block, env.options) });
  }
  return {
    sessionKey: env.sessionKey,
    width: env.width,
    activitySpacingRows: env.activitySpacingRows,
    outputsExpanded: env.outputsExpanded,
    expandAllGroups: env.expandAllGroups,
    blocks: spanned,
  };
}

export function isSelectionSnapshotValid(
  snapshot: SelectionSnapshot | undefined,
  blocks: readonly TranscriptBlock[],
  blockOrder: ReadonlyMap<string, number>,
  env: SelectionSnapshotEnv,
): boolean {
  if (!snapshot || !snapshot.blocks.length) return false;
  if (
    snapshot.sessionKey !== env.sessionKey ||
    snapshot.width !== env.width ||
    snapshot.activitySpacingRows !== env.activitySpacingRows ||
    snapshot.outputsExpanded !== env.outputsExpanded ||
    snapshot.expandAllGroups !== env.expandAllGroups
  ) {
    return false;
  }
  const firstIdx = blockOrder.get(snapshot.blocks[0]!.key);
  if (firstIdx === undefined) return false;
  for (let i = 0; i < snapshot.blocks.length; i += 1) {
    const expected = snapshot.blocks[i]!;
    const live = blocks[firstIdx + i];
    if (!live || live.key !== expected.key) return false;
    if (blockSelectionSignature(live, env.options) !== expected.signature) return false;
  }
  return true;
}

export type SelectableOptions = {
  outputsExpanded?: boolean;
  detailsExpanded?: boolean;
  livePreview?: boolean;
  expandedActionKeys?: ReadonlySet<string>;
  activitySpacingRows?: number;
};

function sanitizeDisplay(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "  ")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

function sanitizeCopyPreserveTabs(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

function handoffSummaryText(text: string): string {
  try {
    return (JSON.parse(text) as { summary: string }).summary;
  } catch {
    return "Saved scout report";
  }
}

function markdownRowDisplayText(row: MarkdownRow): string {
  if (row.rule) return "─".repeat(row.rule);
  return row.runs.map(run => run.text).join("");
}

function markdownRowToSelectable(
  blockKey: string,
  blockRow: number,
  row: MarkdownRow,
  leadLabel: string,
  leadWidth: number,
  isFirstContentRow: boolean,
): SelectableRow {
  const fullDisplay = markdownRowDisplayText(row);
  const labelDisplay = isFirstContentRow ? leadLabel : " ".repeat(leadWidth);
  const extraGutter = row.gutterWidth ?? 0;
  const content = row.rawText !== undefined ? row.rawText : fullDisplay;
  let innerPrefix = "";
  if (extraGutter > 0 && !row.rule && !row.visualPad) {
    let used = 0;
    for (const { segment } of segmenter.segment(fullDisplay)) {
      const size = stringWidth(segment);
      if (used + size > extraGutter) break;
      innerPrefix += segment;
      used += size;
    }
  }
  const displayPrefix = labelDisplay + innerPrefix;
  return {
    blockKey,
    blockRow,
    prefix: labelDisplay + innerPrefix,
    displayPrefix,
    content,
    gutterWidth: leadWidth + extraGutter,
    hardBreak: row.hardBreak ?? true,
    wrapSpace: row.wrapSpace,
    visualPad: row.visualPad,
  };
}

function wrapIntoSelectableRows(
  blockKey: string,
  startRow: number,
  text: string,
  width: number,
  leadLabel: string,
  leadWidth: number,
  padFirstOnly = true,
): SelectableRow[] {
  const rows: SelectableRow[] = [];
  const logicalLines = sanitizeDisplay(text).split("\n");
  let blockRow = startRow;
  for (const logical of logicalLines) {
    const wrapped = wrapDisplayText(logical, Math.max(1, width), { allowOverflow: true });
    const parts = wrapped.length ? wrapped : [""];
    parts.forEach((part, idx) => {
      const useLabel = padFirstOnly ? (blockRow === startRow) : (idx === 0);
      const displayPrefix = useLabel ? leadLabel : " ".repeat(leadWidth);
      rows.push({
        blockKey,
        blockRow,
        prefix: displayPrefix,
        displayPrefix,
        content: part,
        gutterWidth: leadWidth,
        hardBreak: idx === parts.length - 1,
      });
      blockRow += 1;
    });
  }
  return rows;
}

/**
 * Extract display-aligned selectable rows for a single TranscriptBlock (never rebuilds the whole transcript).
 * Row indices match `measureTranscriptBlock` so viewport hit-testing and overlays stay height-invariant.
 */
export function extractBlockSelectableRows(
  block: TranscriptBlock,
  width: number,
  options: SelectableOptions = {},
): SelectableRow[] {
  if (block.kind === "header") {
    const headerRows = (width >= 42 ? 6 : width >= 24 ? 2 : 1) + 1;
    return Array.from({ length: headerRows }, (_, blockRow) => ({
      blockKey: block.key,
      blockRow,
      prefix: "",
      displayPrefix: "",
      content: "",
      gutterWidth: 0,
      hardBreak: true,
      visualPad: true,
    }));
  }

  const expanded = Boolean(options.outputsExpanded || options.detailsExpanded);
  const livePreview = Boolean(options.livePreview);

  if (block.kind === "activity-group") {
    const rows: SelectableRow[] = [];
    const space = block.afterMessage
      ? Math.max(1, Math.min(2, options.activitySpacingRows ?? 1))
      : block.items[0]?.line.spaceBefore ? 1 : 0;
    for (let i = 0; i < space; i++) {
      rows.push({ blockKey: block.key, blockRow: rows.length, prefix: "", displayPrefix: "", content: "", gutterWidth: 0, hardBreak: true, visualPad: true });
    }
    const hasToggle = block.hiddenCount > 0 || (block.expanded && block.items.length > MAX_VISIBLE_COMPLETED_ACTIONS);
    if (hasToggle) {
      const label = block.expanded
        ? `▾ Collapse ${Math.max(0, block.items.length - MAX_VISIBLE_COMPLETED_ACTIONS)} earlier actions`
        : `▸ +${block.hiddenCount} Action${block.hiddenCount === 1 ? "" : "s"} · Expand`;
      rows.push({ blockKey: block.key, blockRow: rows.length, prefix: "  ", displayPrefix: "  ", content: label, gutterWidth: 2, hardBreak: true, visualPad: true });
    }
    for (const item of block.visibleItems) {
      const line = item.line;
      const act = line.activity;
      if (!act) continue;
      const itemExpanded = expanded || !!options.expandedActionKeys?.has(item.key);
      const preview = livePreview && !itemExpanded;
      if (act.category === "command" && line.sourceId?.startsWith("shell-")) {
        const title = sanitizeDisplay(line.text.replace(": Bash: ", ": $ "));
        const glyph = act.completed ? (act.outcome === "failure" ? "✖ " : "✓ ") : "◌ ";
        const plain = sanitizeDisplay(act.detail ?? "Waiting for output…");
        const titleRows = preview ? [title] : wrapDisplayText(title, Math.max(1, width), { allowOverflow: true });
        titleRows.forEach((t, idx) => {
          const prefix = idx === 0 ? glyph : "";
          rows.push({ blockKey: block.key, blockRow: rows.length, prefix, displayPrefix: prefix, content: t, gutterWidth: idx === 0 ? 2 : 0, hardBreak: idx === titleRows.length - 1 });
        });
        const outputLines = plain.split("\n");
        const hidden = preview ? Math.max(0, outputLines.length - 6) : 0;
        if (hidden > 0) {
          rows.push({ blockKey: block.key, blockRow: rows.length, prefix: "", displayPrefix: "", content: `[${hidden} earlier lines · Ctrl+O shows retained output]`, gutterWidth: 0, hardBreak: true, visualPad: true });
        }
        const shown = preview ? outputLines.slice(hidden) : outputLines;
        for (const outLine of shown) {
          if (preview) {
            rows.push({ blockKey: block.key, blockRow: rows.length, prefix: "  ", displayPrefix: "  ", content: outLine, gutterWidth: 2, hardBreak: true });
          } else {
            const wrapped = wrapDisplayText(outLine, Math.max(1, width - 2), { allowOverflow: true });
            (wrapped.length ? wrapped : [""]).forEach((w, idx, arr) => {
              rows.push({ blockKey: block.key, blockRow: rows.length, prefix: "  ", displayPrefix: "  ", content: w, gutterWidth: 2, hardBreak: idx === arr.length - 1 });
            });
          }
        }
        if (!act.completed) {
          rows.push({ blockKey: block.key, blockRow: rows.length, prefix: "", displayPrefix: "", content: "Ctrl+C stops Bash", gutterWidth: 0, hardBreak: true, visualPad: true });
        }
        continue;
      }
      const glyph = act.completed ? (act.outcome === "failure" ? "✖ " : "✓ ") : "◌ ";
      const titleText = formatActivityTitle(line, width, itemExpanded);
      if (preview) {
        rows.push({ blockKey: block.key, blockRow: rows.length, prefix: glyph, displayPrefix: glyph, content: sanitizeDisplay(titleText), gutterWidth: 2, hardBreak: true });
      } else {
        rows.push(...wrapIntoSelectableRows(block.key, rows.length, titleText, Math.max(1, width - 4), glyph, 2, true));
      }
      if (act.detail && itemExpanded) {
        const detailWidth = Math.max(10, width - 4);
        const detailLines = sanitizeDisplay(act.detail).split("\n");
        const shown = preview ? detailLines.slice(-2) : detailLines;
        for (const d of shown) {
          const wrapped = preview ? [d] : wrapDisplayText(d, detailWidth, { allowOverflow: true });
          (wrapped.length ? wrapped : [""]).forEach((w, idx, arr) => {
            rows.push({ blockKey: block.key, blockRow: rows.length, prefix: "  │ ", displayPrefix: "  │ ", content: w, gutterWidth: 4, hardBreak: idx === arr.length - 1 });
          });
        }
      }
    }
    if (!rows.length) {
      rows.push({ blockKey: block.key, blockRow: rows.length, prefix: "  ", displayPrefix: "  ", content: "", gutterWidth: 2, hardBreak: true, visualPad: true });
    }
    return rows;
  }

  const line = block.line;
  const rows: SelectableRow[] = [];
  const leadPad = block.padBefore ?? (line.spaceBefore ? 1 : 0);
  for (let i = 0; i < leadPad; i++) {
    rows.push({ blockKey: block.key, blockRow: i, prefix: "", displayPrefix: "", content: "", gutterWidth: 0, hardBreak: true, visualPad: true });
  }
  const startRow = rows.length;

  if (line.role === "divider") {
    const len = Math.max(20, Math.min(width - 4, 72));
    rows.push({ blockKey: block.key, blockRow: startRow, prefix: "", displayPrefix: "", content: "─".repeat(len), gutterWidth: 0, hardBreak: true, visualPad: true });
    return rows;
  }

  if (line.role === "you" || line.role === "codex" || line.role === "side") {
    const label = line.role === "you" ? "❯ You " : line.role === "codex" ? "◆ Pace " : "◇ Btw  ";
    const labelWidth = line.role === "you" ? 6 : 7;
    const text = formatAcpContentSummary(line);
    const mdRows = markdownRows(sanitizeDisplay(text), Math.max(1, width - labelWidth), line);
    mdRows.forEach((mdRow, idx) => {
      rows.push(markdownRowToSelectable(block.key, startRow + idx, mdRow, label, labelWidth, idx === 0));
    });
    if (line.role === "you" && line.attachments?.length) {
      rows.push({
        blockKey: block.key,
        blockRow: rows.length,
        prefix: " ".repeat(labelWidth),
        displayPrefix: " ".repeat(labelWidth),
        content: formatAttachmentSummary(line.attachments),
        gutterWidth: labelWidth,
        hardBreak: true,
      });
    }
    return rows;
  }

  if (line.role === "error") {
    const mdRows = markdownRows(sanitizeDisplay(line.text), Math.max(1, width - 8), line);
    mdRows.forEach((mdRow, idx) => {
      rows.push(markdownRowToSelectable(block.key, startRow + idx, mdRow, "✖ Pace: ", 8, idx === 0));
    });
    return rows;
  }

  if (line.role === "plan" || line.role === "handoff" || line.role === "debug") {
    const header = `${expanded ? "▾" : "▸"} ${line.role === "plan" ? "Execution plan" : line.role === "handoff" ? "Scout handoff · full report sent to completion" : "Local debug trace"} · Ctrl+O ${expanded ? "collapse" : "expand"}`;
    rows.push({ blockKey: block.key, blockRow: startRow, prefix: "│ ", displayPrefix: "│ ", content: header, gutterWidth: 2, hardBreak: true, visualPad: true });
    const normalized = trimBlankLines(line.text);
    const planLines = line.role === "plan" && !expanded ? normalized.split("\n", 10) : undefined;
    const body = expanded
      ? normalized
      : line.role === "plan"
        ? planLines!.slice(0, 9).join("\n")
        : line.role === "handoff" ? handoffSummaryText(line.text) : normalized.split("\n", 1)[0] ?? "";
    const bodyWidth = Math.max(1, width - 2);
    if (line.role === "plan") {
      const mdRows = markdownRows(sanitizeDisplay(body), bodyWidth, line);
      mdRows.forEach((mdRow, idx) => {
        rows.push(markdownRowToSelectable(block.key, rows.length, mdRow, "│ ", 2, false));
      });
    } else {
      rows.push(...wrapIntoSelectableRows(block.key, rows.length, body, bodyWidth, "│ ", 2, false));
    }
    const fold = line.role === "plan" ? !!planLines && planLines.length > 9 : !expanded;
    if (fold) {
      rows.push({ blockKey: block.key, blockRow: rows.length, prefix: "│ ", displayPrefix: "│ ", content: "More content folded · Ctrl+O to reveal", gutterWidth: 2, hardBreak: true, visualPad: true });
    }
    return rows;
  }

  if (line.role === "system") {
    rows.push(...wrapIntoSelectableRows(block.key, startRow, trimBlankLines(line.text), Math.max(1, width - 9), "◆ System ", 9, true));
    return rows;
  }

  if (isQuestionTranscriptLine(line)) {
    const qRows = questionDisplayLines(line.text, width);
    qRows.forEach(row => {
      const prefix = row.kind === "question"
        ? (row.first ? "? " : "  ")
        : row.kind === "answer"
          ? (row.first ? "  ✓ " : "    ")
          : "    ";
      rows.push({
        blockKey: block.key,
        blockRow: rows.length,
        prefix,
        displayPrefix: prefix,
        content: row.text,
        gutterWidth: row.kind === "question" ? 2 : 4,
        hardBreak: true,
      });
    });
    for (let i = 0; i < (block.padAfter ?? 0); i++) {
      rows.push({ blockKey: block.key, blockRow: rows.length, prefix: "", displayPrefix: "", content: "", gutterWidth: 0, hardBreak: true, visualPad: true });
    }
    return rows;
  }

  if (line.role === "artifact") {
    const meta = line.artifact ?? parseArtifactLineFallback(line.text);
    const label = meta.id ? `[${meta.id}] ${meta.name}` : meta.name;
    rows.push({ blockKey: block.key, blockRow: startRow, prefix: "", displayPrefix: "", content: label, gutterWidth: 0, hardBreak: true });
    return rows;
  }

  if (line.role === "meta") {
    const itemExpanded = expanded || !!options.expandedActionKeys?.has(block.key);
    const base = trimBlankLines(line.text) + (line.detail ? (itemExpanded ? " ▾" : " ▸") : "");
    rows.push(...wrapIntoSelectableRows(block.key, rows.length, base, Math.max(1, width - 1), " ", 1, false));
    if (itemExpanded && line.detail) {
      rows.push(...wrapIntoSelectableRows(block.key, rows.length, line.detail, Math.max(10, width - 5), "  │ ", 4, false));
    }
    return rows;
  }

  if (line.role === "verify-actions") {
    rows.push(...wrapIntoSelectableRows(block.key, startRow, trimBlankLines(line.text), Math.max(10, width - 16), "◇ Weryfikacja ", 16, true));
    return rows;
  }

  rows.push(...wrapIntoSelectableRows(block.key, startRow, trimBlankLines(line.text), Math.max(1, width), "", 0, false));
  return rows;
}

/** Snap a display column to a grapheme boundary inside `text`, returning `[0, stringWidth(text)]`. */
export function snapColumnToGrapheme(text: string, targetCol: number): number {
  if (targetCol <= 0) return 0;
  let col = 0;
  for (const { segment } of segmenter.segment(text)) {
    const w = stringWidth(segment);
    if (col + w > targetCol) return col;
    col += w;
  }
  return col;
}

/** Map a 0-based viewport `(x, y)` coordinate onto a stable `(blockKey, blockRow, col)` point. */
export function resolveVisibleSelectionPoint(
  sliceBlocks: readonly MeasuredBlock[],
  viewportY: number,
  viewportX: number,
  width: number,
  options: SelectableOptions = {},
): SelectionPoint | undefined {
  if (!sliceBlocks.length) return undefined;
  let cursorY = 0;
  let targetMeasured: MeasuredBlock | undefined;
  let localRowOffset = 0;

  for (const measured of sliceBlocks) {
    const visibleRows = measured.visibleRows ?? measured.rowCount;
    if (viewportY < cursorY + visibleRows) {
      targetMeasured = measured;
      localRowOffset = Math.max(0, viewportY - cursorY);
      break;
    }
    cursorY += visibleRows;
  }
  if (!targetMeasured) {
    targetMeasured = sliceBlocks.at(-1)!;
    localRowOffset = Math.max(0, (targetMeasured.visibleRows ?? targetMeasured.rowCount) - 1);
  }
  const blockRow = (targetMeasured.rowOffset ?? 0) + localRowOffset;
  const rows = extractBlockSelectableRows(targetMeasured.block, width, options);
  if (!rows.length) {
    return { blockKey: targetMeasured.block.key, blockRow: 0, col: 0 };
  }
  const clampedRow = Math.max(0, Math.min(rows.length - 1, blockRow));
  const row = rows[clampedRow]!;
  const contentCol = Math.max(0, viewportX - row.gutterWidth);
  const col = snapColumnToGrapheme(row.content, contentCol);
  return { blockKey: targetMeasured.block.key, blockRow: clampedRow, col };
}

/** Resolve a safe hyperlink destination under a 0-based viewport `(x, y)` coordinate using cached Markdown rows. */
export function resolveVisibleLinkTarget(
  sliceBlocks: readonly MeasuredBlock[],
  viewportY: number,
  viewportX: number,
  width: number,
  options: SelectableOptions = {},
  baseDir?: string,
): { label: string; target: string } | undefined {
  if (!sliceBlocks.length || viewportY < 0 || viewportX < 0) return undefined;
  let cursorY = 0;
  let targetMeasured: MeasuredBlock | undefined;
  let localRowOffset = 0;

  for (const measured of sliceBlocks) {
    const visibleRows = measured.visibleRows ?? measured.rowCount;
    if (viewportY < cursorY + visibleRows) {
      targetMeasured = measured;
      localRowOffset = Math.max(0, viewportY - cursorY);
      break;
    }
    cursorY += visibleRows;
  }
  if (!targetMeasured || targetMeasured.block.kind !== "entry") return undefined;
  const block = targetMeasured.block;
  const line = block.line;
  const blockRow = (targetMeasured.rowOffset ?? 0) + localRowOffset;
  const expanded = Boolean(options.outputsExpanded || options.detailsExpanded || options.expandedActionKeys?.has(block.key));
  const leadPad = block.padBefore ?? (line.spaceBefore ? 1 : 0);
  const contentRow = blockRow - leadPad;
  if (contentRow < 0) return undefined;

  let mdSource: string | undefined;
  let labelWidth = 0;
  let mdRowIndex = contentRow;
  if (line.role === "you" || line.role === "codex" || line.role === "side") {
    mdSource = formatAcpContentSummary(line);
    labelWidth = line.role === "you" ? 6 : 7;
  } else if (line.role === "error") {
    mdSource = line.text;
    labelWidth = 8;
  } else if (line.role === "plan") {
    const normalized = trimBlankLines(line.text);
    mdSource = expanded ? normalized : normalized.split("\n", 10).slice(0, 9).join("\n");
    labelWidth = 2;
    mdRowIndex = contentRow - 1;
    if (mdRowIndex < 0) return undefined;
  } else {
    return undefined;
  }

  const x = viewportX - labelWidth;
  if (x < 0) return undefined;
  const mdRows = markdownRows(sanitizeDisplay(mdSource), Math.max(1, width - labelWidth), line);
  const mdRow = mdRows[mdRowIndex];
  if (!mdRow || mdRow.codeBlock || mdRow.rule) return undefined;

  let col = 0;
  for (const run of mdRow.runs) {
    const runWidth = stringWidth(run.text);
    if (x >= col && x < col + runWidth) {
      if (!run.url) return undefined;
      const target = terminalLinkTarget(run.url, baseDir);
      return target ? { label: run.text, target } : undefined;
    }
    col += runWidth;
  }
  return undefined;
}

export function sameSelectionPoint(a: SelectionPoint | undefined, b: SelectionPoint | undefined): boolean {
  return a?.blockKey === b?.blockKey && a?.blockRow === b?.blockRow && a?.col === b?.col;
}

export function normalizeSelection(
  selection: TranscriptSelection,
  blockOrder: ReadonlyMap<string, number>,
): NormalizedSelection | undefined {
  const anchorIdx = blockOrder.get(selection.anchor.blockKey);
  const focusIdx = blockOrder.get(selection.focus.blockKey);
  if (anchorIdx === undefined || focusIdx === undefined) return undefined;
  const cmp = anchorIdx !== focusIdx
    ? anchorIdx - focusIdx
    : selection.anchor.blockRow !== selection.focus.blockRow
      ? selection.anchor.blockRow - selection.focus.blockRow
      : selection.anchor.col - selection.focus.col;
  if (cmp <= 0) {
    return { start: selection.anchor, end: selection.focus, startBlockIndex: anchorIdx, endBlockIndex: focusIdx };
  }
  return { start: selection.focus, end: selection.anchor, startBlockIndex: focusIdx, endBlockIndex: anchorIdx };
}

/** Extract clean plain text for the selected range across only the blocks spanned by `selection`. */
export function extractSelectionText(
  blocks: readonly TranscriptBlock[],
  blockOrder: ReadonlyMap<string, number>,
  selection: TranscriptSelection,
  width: number,
  options: SelectableOptions = {},
): string {
  const norm = normalizeSelection(selection, blockOrder);
  if (!norm) return "";
  if (
    norm.start.blockKey === norm.end.blockKey &&
    norm.start.blockRow === norm.end.blockRow &&
    norm.start.col === norm.end.col
  ) {
    return "";
  }

  const collected: { text: string; hardBreak: boolean; wrapSpace?: boolean; visualPad?: boolean }[] = [];
  for (let bIdx = norm.startBlockIndex; bIdx <= norm.endBlockIndex; bIdx += 1) {
    const block = blocks[bIdx];
    if (!block) continue;
    const rows = extractBlockSelectableRows(block, width, options);
    const firstRow = bIdx === norm.startBlockIndex ? Math.max(0, norm.start.blockRow) : 0;
    const lastRow = bIdx === norm.endBlockIndex ? Math.min(rows.length - 1, norm.end.blockRow) : rows.length - 1;
    for (let rIdx = firstRow; rIdx <= lastRow; rIdx += 1) {
      const row = rows[rIdx];
      if (!row) continue;
      const isStart = bIdx === norm.startBlockIndex && rIdx === norm.start.blockRow;
      const isEnd = bIdx === norm.endBlockIndex && rIdx === norm.end.blockRow;
      const startCol = isStart ? norm.start.col : 0;
      const endCol = isEnd ? norm.end.col : stringWidth(row.content);
      const { selected } = sliceGraphemesByColumns(row.content, startCol, endCol);
      const hardBreak = isEnd || rIdx === lastRow ? true : row.hardBreak;
      collected.push({ text: selected, hardBreak, wrapSpace: row.wrapSpace, visualPad: row.visualPad });
    }
  }

  // Trim visual padding rows (e.g. code-block vertical breathing room / logo spacer) at selection edges only.
  while (collected.length && collected[0]!.visualPad && !collected[0]!.text) collected.shift();
  while (collected.length && collected.at(-1)!.visualPad && !collected.at(-1)!.text) collected.pop();

  let out = "";
  for (let i = 0; i < collected.length; i += 1) {
    const part = collected[i]!;
    out += part.text;
    if (i < collected.length - 1) {
      if (part.hardBreak) out += "\n";
      else if (part.wrapSpace && part.text && collected[i + 1]!.text) out += " ";
    }
  }
  return out;
}

/** Keyboard-copy fallback for a single focused block: preserves original tabs, indentation, Unicode, and literal pipes. */
export function extractBlockCopyText(block: TranscriptBlock | undefined): string {
  if (!block || block.kind === "header") return "";
  if (block.kind === "activity-group") {
    return block.visibleItems
      .map(item => {
        const line = item.line;
        const parts = [sanitizeCopyPreserveTabs(line.text)];
        if (line.activity?.detail) parts.push(sanitizeCopyPreserveTabs(line.activity.detail));
        return parts.join("\n");
      })
      .join("\n\n");
  }
  const line = block.line;
  if (line.role === "you" || line.role === "codex" || line.role === "side") {
    return sanitizeCopyPreserveTabs(formatAcpContentSummary(line));
  }
  if (line.role === "artifact") {
    const meta = line.artifact ?? parseArtifactLineFallback(line.text);
    return meta.id ? `[${meta.id}] ${meta.name}` : meta.name;
  }
  return sanitizeCopyPreserveTabs(line.text);
}
