import { Fragment, memo, useRef } from "react";
import { parseArtifactLineFallback } from "../core/system/artifacts.js";
import { ArtifactCard } from "../ui/features/ArtifactCard.js";
import { AttachmentChipRow } from "../ui/features/AttachmentChip.js";
import { ColorSweep, WorkSpinner } from "./WorkingStatus.js";
import { useTheme } from "../shared/colors.js";
import { ThemedRule } from "./ThemedRule.js";
import { Box, Text } from "ink";
import { stripVTControlCharacters } from "node:util";
import { MarkdownText, markdownRows, trimBlankLines } from "./TranscriptMarkdown.js";
import { countWrappedDisplayText, wrapDisplayText, wrapDisplayTextWindow } from "./display-wrap.js";
import { parseDiffRows } from "./diff-rows.js";
import {
  formatAcpContentSummary,
  formatActivityTitle,
  buildViewportSlice,
  isQuestionTranscriptLine,
  MAX_VISIBLE_COMPLETED_ACTIONS,
  projectTranscript,
  questionDisplayLines,
  TranscriptProjectionCache,
  TranscriptViewportCache,
  type ActivityItemRowWindow,
  type ActivityGroupBlock,
  type ProjectedActivityItem,
  type TranscriptBlock,
  type TranscriptLine,
} from "../ui/features/transcript-projection.js";
import {
  blockSelectionFor,
  sameBlockSelection,
  selectionSpanForRow,
  sliceGraphemesByColumns,
  type BlockSelection,
  type NormalizedSelection,
  type RowSelectionSpan,
} from "../ui/features/transcript-selection.js";
import { Header, HeaderLogo, letterGradients } from "./Header.js";
export { Header, letterGradients };

export type Line = TranscriptLine;

export function settleTurnActivities(lines: Line[], turnId: number, now = Date.now()): Line[] {
  const prefix = `turn-${turnId}-`;
  return lines.map(line => line.sourceId?.startsWith(prefix) && line.activity && !line.activity.completed
    ? {
        ...line,
        activity: {
          ...line.activity,
          completed: true,
          durationMs: line.activity.startedAt === undefined ? undefined : now - line.activity.startedAt,
        },
      }
    : line);
}

const activityColors = {
  thinking: "accent",
  command: "primary",
  files: "warning",
  tool: "primary",
  search: "primary",
  plan: "accent",
} as const;

function sanitizeDetailText(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "  ")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

function wrapPreservingIndent(line: string, width: number): string[] {
  if (!line) return [" "];
  const safeWidth = Math.max(1, width);
  const leading = line.match(/^ +/)?.[0] ?? "";
  if (!leading || leading.length >= safeWidth) {
    const wrapped = wrapDisplayText(line, safeWidth, { allowOverflow: true });
    return wrapped.length ? wrapped : [" "];
  }
  const rest = line.slice(leading.length);
  if (!rest) return [leading];
  const wrapped = wrapDisplayText(rest, Math.max(1, safeWidth - leading.length), { allowOverflow: true });
  return wrapped.length ? wrapped.map((part, idx) => (idx === 0 ? leading + part : part)) : [leading];
}

function renderSelectionSpan(text: string, span: RowSelectionSpan | undefined, highlightColor: string | undefined) {
  if (!span || !text) return text;
  const { before, selected, after } = sliceGraphemesByColumns(text, span.startCol, span.endCol);
  if (!selected) return text;
  return (
    <>
      {before}
      <Text inverse color={highlightColor}>{selected}</Text>
      {after}
    </>
  );
}

function renderSelectedLines(
  rows: readonly string[],
  startRow: number,
  selection: BlockSelection | undefined,
  highlightColor: string | undefined,
) {
  if (!selection || !rows.length) return rows.join("\n") || " ";
  let anySelected = false;
  for (let i = 0; i < rows.length; i += 1) {
    if (selectionSpanForRow(selection, startRow + i)) { anySelected = true; break; }
  }
  if (!anySelected) return rows.join("\n") || " ";
  return rows.map((row, i) => (
    <Fragment key={i}>
      {i > 0 ? "\n" : ""}
      {renderSelectionSpan(row, selectionSpanForRow(selection, startRow + i), highlightColor)}
    </Fragment>
  ));
}

function selectionOverlapsRange(selection: BlockSelection | undefined, startRow: number, rowCount: number): boolean {
  if (!selection || rowCount <= 0) return false;
  for (let i = 0; i < rowCount; i += 1) {
    if (selectionSpanForRow(selection, startRow + i)) return true;
  }
  return false;
}

function DiffDetail({
  detail,
  width,
  livePreview,
  selection,
  startRow = 0,
}: {
  detail: string;
  width: number;
  livePreview: boolean;
  selection?: BlockSelection;
  startRow?: number;
}) {
  const theme = useTheme();
  const rows = parseDiffRows(sanitizeDetailText(detail));
  // Older saved activities may contain bare +/- lines without hunk headers.
  const bare = !rows.some(row => row.kind === "hunk");
  const innerWidth = Math.max(10, width - 4);
  const visibleRows = livePreview ? rows.slice(-2) : rows;
  let rowCursor = startRow;
  return (
    <Box flexDirection="column">
      {visibleRows.map((row, index) => {
        const color =
          row.kind === "addition" || (bare && row.text.startsWith("+") && !row.text.startsWith("+++"))
            ? theme.success
            : row.kind === "deletion" || (bare && row.text.startsWith("-") && !row.text.startsWith("---"))
              ? theme.error
              : theme.muted;
        const textLines = livePreview
          ? [row.text || " "]
          : wrapPreservingIndent(row.text, innerWidth);
        const lineStartRow = rowCursor;
        rowCursor += textLines.length;
        return (
          <Text key={index} color={color} wrap={livePreview ? "truncate" : undefined}>
            {renderSelectedLines(textLines, lineStartRow, selection, theme.focus)}
          </Text>
        );
      })}
    </Box>
  );
}

function ShellOutput({
  line,
  width,
  preview,
  tick,
  selection,
  startRow = 0,
}: {
  line: Line;
  width: number;
  preview: boolean;
  tick?: number;
  selection?: BlockSelection;
  startRow?: number;
}) {
  const theme = useTheme();
  const activity = line.activity!;
  const plainText = (text: string) => sanitizeDetailText(text);
  const titleText = plainText(line.text.replace(": Bash: ", ": $ "));
  const titleLines = preview ? [titleText] : wrapDisplayText(titleText, Math.max(1, width), { allowOverflow: true });
  const output = plainText(activity.detail ?? "Waiting for output…").split("\n");
  const hidden = preview ? Math.max(0, output.length - 6) : 0;
  const innerWidth = Math.max(10, width - 2);
  const outputLines = preview
    ? output.slice(hidden)
    : output.slice(hidden).flatMap(row => wrapPreservingIndent(row, innerWidth));
  const outputStartRow = startRow + titleLines.length + (hidden ? 1 : 0);
  return (
    <Box flexDirection="column" width={width}>
      <Text color={activity.outcome === "failure" ? theme.error : theme.primary} bold wrap={preview ? "truncate" : "wrap"}>
        {activity.completed ? (activity.outcome === "failure" ? "✖" : "✓") : <WorkSpinner tick={tick} />}{" "}
        {renderSelectedLines(titleLines, startRow, selection, theme.focus)}
      </Text>
      {hidden ? <Text color={theme.muted}>[{hidden} earlier lines · Ctrl+O shows retained output]</Text> : null}
      <Box paddingLeft={2} flexDirection="column">
        <Text wrap={preview ? "truncate" : undefined}>{renderSelectedLines(outputLines, outputStartRow, selection, theme.focus)}</Text>
      </Box>
      {!activity.completed ? <Text color={theme.muted}>Ctrl+C stops Bash</Text> : null}
    </Box>
  );
}

function tailLogicalLines(text: string, limit: number): string[] {
  let start = text.length;
  let before = text.length - 1;
  for (let index = 0; index < limit; index += 1) {
    const newline = text.lastIndexOf("\n", before);
    if (newline < 0) {
      start = 0;
      break;
    }
    start = newline + 1;
    before = newline - 1;
  }
  return text.slice(start).split("\n").slice(-limit);
}

function logicalLineCount(text: string): number {
  let count = 1;
  for (let index = 0; index < text.length; index += 1) if (text.charCodeAt(index) === 10) count += 1;
  return count;
}

function ShellOutputWindow({
  line,
  width,
  preview,
  tick,
  rowWindow,
  selection,
  startRow = 0,
}: {
  line: Line;
  width: number;
  preview: boolean;
  tick?: number;
  rowWindow: { offset: number; rows: number };
  selection?: BlockSelection;
  startRow?: number;
}) {
  const theme = useTheme();
  const activity = line.activity!;
  const title = sanitizeDetailText(line.text.replace(": Bash: ", ": $ "));
  const output = sanitizeDetailText(activity.detail ?? "Waiting for output…");
  const titleRows = preview ? 1 : countWrappedDisplayText(title, width, line);
  const logicalOutputRows = logicalLineCount(output);
  const hiddenRows = preview && logicalOutputRows > 6 ? 1 : 0;
  const outputRows = preview
    ? Math.min(logicalOutputRows, 6)
    : countWrappedDisplayText(output, Math.max(10, width - 2), line);
  const outputStart = titleRows + hiddenRows;
  const activeStart = outputStart + outputRows;
  const end = rowWindow.offset + rowWindow.rows;
  const titleOffset = Math.min(rowWindow.offset, titleRows);
  const visibleTitleRows = Math.min(Math.max(0, titleRows - titleOffset), Math.max(0, end - Math.max(rowWindow.offset, 0)));
  const visibleOutputStart = Math.max(rowWindow.offset, outputStart);
  const visibleOutputRows = Math.max(0, Math.min(outputRows - Math.max(0, visibleOutputStart - outputStart), end - visibleOutputStart));
  const outputOffset = Math.max(0, visibleOutputStart - outputStart);
  const hiddenVisible = hiddenRows > 0 && outputStart - 1 >= rowWindow.offset && outputStart - 1 < end;
  const activeVisible = !activity.completed && activeStart >= rowWindow.offset && activeStart < end;
  const titleSlice = wrapDisplayTextWindow(title, width, titleOffset, visibleTitleRows, line);
  const outputSlice = preview
    ? tailLogicalLines(output, 6).slice(outputOffset, outputOffset + visibleOutputRows)
    : wrapDisplayTextWindow(output, Math.max(10, width - 2), outputOffset, visibleOutputRows, line);

  return (
    <Box flexDirection="column" width={width}>
      {visibleTitleRows ? (
        <Text color={activity.outcome === "failure" ? theme.error : theme.primary} bold wrap={preview ? "truncate" : "wrap"}>
          {rowWindow.offset === 0 ? <>{activity.completed ? (activity.outcome === "failure" ? "✖" : "✓") : <WorkSpinner tick={tick} />} </> : null}
          {renderSelectedLines(titleSlice, startRow + titleOffset, selection, theme.focus)}
        </Text>
      ) : null}
      {hiddenVisible ? <Text color={theme.muted}>[{Math.max(1, logicalOutputRows - 6)} earlier lines · Ctrl+O shows retained output]</Text> : null}
      {visibleOutputRows ? (
        <Box paddingLeft={2}>
          <Text wrap={preview ? "truncate" : undefined}>{renderSelectedLines(outputSlice, startRow + outputStart + outputOffset, selection, theme.focus)}</Text>
        </Box>
      ) : null}
      {activeVisible ? <Text color={theme.muted}>Ctrl+C stops Bash</Text> : null}
    </Box>
  );
}

function ActivityItemRow({
  item,
  width,
  expanded,
  preview,
  tick,
  focused = false,
  rowWindow,
  selection,
  startRow = 0,
}: {
  item: ProjectedActivityItem;
  width: number;
  expanded: boolean;
  preview: boolean;
  tick?: number;
  focused?: boolean;
  rowWindow?: { offset: number; rows: number; totalRows: number };
  selection?: BlockSelection;
  startRow?: number;
}) {
  const theme = useTheme();
  const line = item.line;
  const activity = line.activity!;
  const completedGlyph = activity.outcome === "failure" ? "✖" : "✓";
  const glyphColor = !activity.completed
    ? theme.dim
    : activity.outcome === "failure"
      ? theme.error
      : theme.success;
  const titleColor = activity.outcome === "failure"
    ? theme.error
    : focused
      ? theme.focus
      : theme[activityColors[activity.category]];
  const compactActiveAcp = !activity.completed && !line.pendingApproval && preview && !expanded && !(activity.category === "command" && line.sourceId?.startsWith("shell-"));
  if (rowWindow && (rowWindow.offset > 0 || rowWindow.rows < rowWindow.totalRows)) {
    if (activity.category === "command" && line.sourceId?.startsWith("shell-")) {
      return <ShellOutputWindow line={line} width={width} preview={preview} tick={tick} rowWindow={rowWindow} selection={selection} startRow={startRow} />;
    }
    const bodyWidth = Math.max(1, width - 4);
    const content = [formatActivityTitle(line, width, expanded), ...(expanded && activity.detail ? [activity.detail] : [])].join("\n");
    const rows = wrapDisplayTextWindow(sanitizeDetailText(content), bodyWidth, rowWindow.offset, rowWindow.rows, line);
    return (
      <Text color={titleColor} bold={focused || activity.category === "command"}>
        {rowWindow.offset === 0 ? <>{activity.completed ? completedGlyph : compactActiveAcp ? "◌" : <WorkSpinner tick={tick} />} </> : null}
        {renderSelectedLines(rows, startRow + rowWindow.offset, selection, theme.focus)}
      </Text>
    );
  }
  if (activity.category === "command" && line.sourceId?.startsWith("shell-")) {
    return <ShellOutput line={line} width={width} preview={preview} tick={tick} selection={selection} startRow={startRow} />;
  }
  if (compactActiveAcp) {
    const titleText = sanitizeDetailText(formatActivityTitle(line, width));
    return (
      <Box gap={1} width={width}>
        <Box flexShrink={0}>
          <Text color={theme.dim}>◌</Text>
        </Box>
        <Box flexShrink={1}>
          <Text wrap="truncate" color={theme.muted}>
            {renderSelectionSpan(titleText, selectionSpanForRow(selection, startRow), theme.focus)}
          </Text>
        </Box>
      </Box>
    );
  }
  const titleText = sanitizeDetailText(formatActivityTitle(line, width, expanded));
  const titleLines = preview ? [titleText] : wrapDisplayText(titleText, Math.max(1, width - 4), { allowOverflow: true });
  const titleRowCount = Math.max(1, titleLines.length);
  const titleSelected = selectionOverlapsRange(selection, startRow, titleRowCount);
  const detailStartRow = startRow + titleRowCount;
  return (
    <Box flexDirection="column" width={width}>
      <Box gap={1} width={width}>
        <Box flexShrink={0}>
          <Text color={glyphColor}>{activity.completed ? completedGlyph : <WorkSpinner tick={tick} />}</Text>
        </Box>
        <Box flexShrink={1}>
          <Text wrap={preview ? "truncate" : "wrap"} color={titleColor} bold={focused || activity.category === "command"}>
            {!activity.completed && !expanded && !titleSelected
              ? <ColorSweep text={formatActivityTitle(line, width)} tick={tick} />
              : renderSelectedLines(titleLines, startRow, selection, theme.focus)}
          </Text>
        </Box>
        {activity.detail ? (
          <Box flexShrink={0}>
            <Text dimColor>{expanded ? "▾" : "▸"}</Text>
          </Box>
        ) : null}
      </Box>
      {activity.detail && expanded ? (
        <Box
          marginLeft={2}
          paddingLeft={1}
          borderStyle="single"
          borderLeft
          borderRight={false}
          borderTop={false}
          borderBottom={false}
          borderColor={theme.border}
          width={width ? Math.max(10, width - 2) : undefined}
        >
          {activity.category === "files" ? (
            <DiffDetail detail={activity.detail} width={width} livePreview={preview} selection={selection} startRow={detailStartRow} />
          ) : (() => {
            const safeDetail = sanitizeDetailText(activity.detail);
            const detailWidth = Math.max(10, width - 4);
            const wrapped = preview
              ? safeDetail.slice(-500).split("\n").slice(-2)
              : safeDetail.split("\n").flatMap(row => wrapPreservingIndent(row, detailWidth));
            return (
              <Text color={theme.dim} wrap={preview ? "truncate" : undefined}>
                {renderSelectedLines(wrapped, detailStartRow, selection, theme.focus)}
              </Text>
            );
          })()}
        </Box>
      ) : null}
    </Box>
  );
}

function sameActivityWindows(left?: readonly ActivityItemRowWindow[], right?: readonly ActivityItemRowWindow[]): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a.item !== b.item || a.startRow !== b.startRow || a.offset !== b.offset || a.rows !== b.rows || a.totalRows !== b.totalRows) return false;
  }
  return true;
}

type ActivityGroupViewProps = {
  group: ActivityGroupBlock;
  width: number;
  outputsExpanded: boolean;
  detailsExpanded: boolean;
  livePreview: boolean;
  tick?: number;
  expandedActionKeys?: ReadonlySet<string>;
  focusedTargetKey?: string;
  activitySpacingRows?: number;
  selection?: BlockSelection;
  rowWindow?: {
    offset: number;
    rows: number;
    totalRows: number;
    activityItems?: readonly ActivityItemRowWindow[];
    activityToggleVisible?: boolean;
  };
};

const ActivityGroupView = memo(function ActivityGroupView({
  group,
  width,
  outputsExpanded,
  detailsExpanded,
  livePreview,
  tick,
  expandedActionKeys,
  focusedTargetKey,
  activitySpacingRows = 1,
  selection,
  rowWindow,
}: ActivityGroupViewProps) {
  const theme = useTheme();
  const spaceBefore = group.items[0]?.line.spaceBefore ?? false;
  const globalExpanded = outputsExpanded || detailsExpanded;
  const showToggle = group.hiddenCount > 0 || (group.expanded && group.items.length > MAX_VISIBLE_COMPLETED_ACTIONS);
  const toggleFocused = focusedTargetKey === group.key;
  const gapRows = group.afterMessage ? Math.max(1, Math.min(2, activitySpacingRows)) : spaceBefore ? 1 : 0;
  const rowOffset = rowWindow?.offset ?? 0;
  const leadingGapRows = Math.max(0, gapRows - rowOffset);
  const visibleItems = rowWindow
    ? (rowWindow.activityItems ?? []).map(itemWindow => ({
        item: itemWindow.item,
        startRow: itemWindow.startRow,
        rowWindow: { offset: itemWindow.offset, rows: itemWindow.rows, totalRows: itemWindow.totalRows },
      }))
    : group.visibleItems.map(item => ({ item, startRow: gapRows, rowWindow: undefined }));
  const toggleVisible = showToggle && (!rowWindow || rowWindow.activityToggleVisible);

  return (
    <Box flexDirection="column" marginTop={leadingGapRows} width={width}>
      {toggleVisible ? (
        <Box paddingLeft={2} width={width}>
          <Text color={toggleFocused ? theme.focus : theme.muted} bold={toggleFocused}>
            {group.expanded
              ? `▾ Collapse ${Math.max(0, group.items.length - MAX_VISIBLE_COMPLETED_ACTIONS)} earlier actions`
              : `▸ +${group.hiddenCount} Action${group.hiddenCount === 1 ? "" : "s"} · Expand`}
          </Text>
        </Box>
      ) : null}
      {visibleItems.map(({ item, startRow, rowWindow: itemRowWindow }) => {
        const itemExpanded = globalExpanded || !!expandedActionKeys?.has(item.key);
        const preview = livePreview && !itemExpanded;
        return (
          <ActivityItemRow
            key={item.key}
            item={item}
            width={width}
            expanded={itemExpanded}
            preview={preview}
            tick={tick}
            focused={focusedTargetKey === item.key}
            rowWindow={itemRowWindow}
            selection={selection}
            startRow={startRow}
          />
        );
      })}
    </Box>
  );
}, (previous, next) => previous.group === next.group &&
  previous.width === next.width &&
  previous.outputsExpanded === next.outputsExpanded &&
  previous.detailsExpanded === next.detailsExpanded &&
  previous.livePreview === next.livePreview &&
  previous.tick === next.tick &&
  previous.expandedActionKeys === next.expandedActionKeys &&
  previous.focusedTargetKey === next.focusedTargetKey &&
  previous.activitySpacingRows === next.activitySpacingRows &&
  sameBlockSelection(previous.selection, next.selection) &&
  previous.rowWindow?.offset === next.rowWindow?.offset &&
  previous.rowWindow?.rows === next.rowWindow?.rows &&
  previous.rowWindow?.totalRows === next.rowWindow?.totalRows &&
  previous.rowWindow?.activityToggleVisible === next.rowWindow?.activityToggleVisible &&
  sameActivityWindows(previous.rowWindow?.activityItems, next.rowWindow?.activityItems));

const EntryRow = memo(function EntryRow({
  line,
  width,
  expanded,
  highlighted = false,
  focusedActionIndex = 0,
  padBefore,
  padAfter = 0,
  baseDir,
  selection,
  rowWindow,
}: {
  line: Line;
  width: number;
  expanded: boolean;
  highlighted?: boolean;
  focusedActionIndex?: number;
  padBefore?: number;
  padAfter?: number;
  baseDir?: string;
  selection?: BlockSelection;
  rowWindow?: { offset: number; rows: number; totalRows: number };
}) {
  const theme = useTheme();
  const baseRow = padBefore ?? (line.spaceBefore ? 1 : 0);
  if (rowWindow && (rowWindow.offset > 0 || rowWindow.rows < rowWindow.totalRows) && line.role === "artifact") {
    const marginRows = line.spaceBefore ? 1 : 0;
    const leadingRows = Math.max(0, marginRows - rowWindow.offset);
    const contentOffset = Math.max(0, rowWindow.offset - marginRows);
    const contentRows = Math.max(0, rowWindow.rows - leadingRows);
    if (!contentRows) return <Box marginTop={leadingRows} width={width} />;
    return (
      <Box marginTop={leadingRows} height={contentRows} width={width} overflowY="hidden">
        <Box marginTop={-contentOffset} flexShrink={0}>
          <ArtifactCard
            meta={line.artifact ?? parseArtifactLineFallback(line.text)}
            width={width}
            focused={highlighted}
            selected={Boolean(selection)}
            focusedActionIndex={focusedActionIndex}
          />
        </Box>
      </Box>
    );
  }
  if (rowWindow && (rowWindow.offset > 0 || rowWindow.rows < rowWindow.totalRows) &&
    ["you", "codex", "side", "error", "system"].includes(line.role)) {
    const marginRows = line.spaceBefore ? 1 : 0;
    const leadingRows = Math.max(0, marginRows - rowWindow.offset);
    const contentOffset = Math.max(0, rowWindow.offset - marginRows);
    const contentRows = Math.max(0, rowWindow.rows - leadingRows);
    if (!contentRows) return <Box marginTop={leadingRows} width={width} />;

    const source = line.role === "you" || line.role === "codex" || line.role === "side"
      ? formatAcpContentSummary(line)
      : line.text;
    const label = line.role === "you" ? "❯ You" : line.role === "codex" ? "◆ Pace"
      : line.role === "side" ? "◇ Btw " : line.role === "error" ? "✖ Pace:" : "◆ System";
    const labelWidth = line.role === "you" ? 6 : line.role === "codex" || line.role === "side" ? 7
      : line.role === "error" ? 8 : 9;
    const contentWidth = Math.max(1, width - labelWidth);
    const color = line.role === "error" ? theme.error : line.role === "system" ? theme.muted
      : line.role === "you" ? theme.primary : line.role === "codex" ? theme.secondary : line.role === "side" ? theme.accent : undefined;
    const showLabel = contentOffset === 0 && ["you", "codex", "side", "error", "system"].includes(line.role);
    const mdRowCount = line.role === "you" && line.attachments?.length ? markdownRows(sanitizeDetailText(source), contentWidth, line).length : 0;
    return (
      <Box gap={showLabel ? 1 : 0} marginTop={leadingRows} paddingLeft={showLabel ? 0 : labelWidth} width={width}>
        {showLabel ? <Box flexShrink={0}><Text color={color} bold>{label}</Text></Box> : null}
        <Box flexGrow={1} flexShrink={1} flexDirection="column">
          {line.role === "system"
            ? <Text color={theme.muted}>{renderSelectedLines(wrapDisplayTextWindow(sanitizeDetailText(trimBlankLines(source)), contentWidth, contentOffset, contentRows, line), baseRow + contentOffset, selection, theme.focus)}</Text>
            : <MarkdownText owner={line} source={sanitizeDetailText(source)} rowWindow={{ offset: contentOffset, rows: Math.max(0, contentRows - (line.role === "you" && line.attachments?.length && contentOffset + contentRows > mdRowCount ? 1 : 0)) }} color={line.role === "side" ? theme.muted : line.role === "error" ? color : undefined} width={contentWidth} selection={selection} selectionRowOffset={baseRow} baseDir={baseDir} />}
          {line.role === "you" && line.attachments?.length && contentOffset + contentRows > mdRowCount ? (
            <AttachmentChipRow attachments={line.attachments} width={contentWidth} />
          ) : null}
        </Box>
      </Box>
    );
  }
  if (rowWindow && (rowWindow.offset > 0 || rowWindow.rows < rowWindow.totalRows)) {
    const marginRows = line.spaceBefore ? 1 : 0;
    const leadingRows = Math.max(0, marginRows - rowWindow.offset);
    const contentOffset = Math.max(0, rowWindow.offset - marginRows);
    const contentRows = Math.max(0, rowWindow.rows - leadingRows);
    if (!contentRows) return <Box marginTop={leadingRows} width={width} />;

    if (line.role === "plan" || line.role === "handoff" || line.role === "debug") {
      const normalized = trimBlankLines(line.text);
      const planLines = line.role === "plan" && !expanded ? normalized.split("\n", 10) : undefined;
      const body = expanded ? normalized : line.role === "plan"
        ? planLines!.slice(0, 9).join("\n")
        : line.role === "handoff" ? handoffSummary(line.text) : normalized.split("\n", 1)[0] ?? "";
      const bodyWidth = Math.max(1, width - 2);
      const safeBody = sanitizeDetailText(body);
      const bodyTotal = line.role === "plan" ? markdownRows(safeBody, bodyWidth, line).length : countWrappedDisplayText(safeBody, bodyWidth, line);
      const fold = line.role === "plan" ? !!planLines && planLines.length > 9 : !expanded;
      const foldOffset = 1 + bodyTotal;
      const headerVisible = contentOffset === 0;
      const bodyOffset = Math.max(0, contentOffset - 1);
      const bodyRowsAvailable = Math.max(0, contentRows - (headerVisible ? 1 : 0));
      const bodyRows = Math.min(Math.max(0, bodyTotal - bodyOffset), bodyRowsAvailable);
      const visibleBody = line.role === "plan" ? [] : wrapDisplayTextWindow(safeBody, bodyWidth, bodyOffset, bodyRows, line);
      const foldVisible = fold && foldOffset >= contentOffset && foldOffset < contentOffset + contentRows;
      return (
        <Box
          flexDirection="column"
          marginTop={leadingRows}
          borderLeft
          borderStyle="single"
          borderTop={false}
          borderRight={false}
          borderBottom={false}
          borderColor={highlighted ? theme.focus : theme.accent}
          paddingLeft={1}
          width={width}
        >
          {headerVisible ? (
            <Text color={highlighted ? theme.focus : theme.accent} bold>
              {expanded ? "▾" : "▸"} {line.role === "plan" ? "Execution plan" : line.role === "handoff" ? "Scout handoff · full report sent to completion" : "Local debug trace"} · Ctrl+O {expanded ? "collapse" : "expand"}
            </Text>
          ) : null}
          {bodyRows > 0
            ? line.role === "plan"
              ? <MarkdownText owner={line} source={safeBody} rowWindow={{ offset: bodyOffset, rows: bodyRows }} width={bodyWidth} selection={selection} selectionRowOffset={baseRow + 1} baseDir={baseDir} />
              : <Text color={theme.muted}>{renderSelectedLines(visibleBody, baseRow + 1 + bodyOffset, selection, theme.focus)}</Text>
            : null}
          {foldVisible ? <Text dimColor>More content folded · Ctrl+O to reveal</Text> : null}
        </Box>
      );
    }

    if (line.role === "meta") {
      const base = sanitizeDetailText(trimBlankLines(line.text) + (line.detail ? (expanded ? " ▾" : " ▸") : ""));
      const baseWidth = Math.max(1, width - 1);
      const baseTotal = countWrappedDisplayText(base, baseWidth, line);
      const detail = expanded && line.detail ? sanitizeDetailText(line.detail) : "";
      const detailWidth = Math.max(10, width - 5);
      const detailTotal = detail ? countWrappedDisplayText(detail, detailWidth, line) : 0;
      const baseOffset = Math.min(contentOffset, baseTotal);
      const baseRows = Math.min(Math.max(0, baseTotal - baseOffset), contentRows);
      const detailOffset = Math.max(0, contentOffset - baseTotal);
      const detailRows = Math.min(Math.max(0, detailTotal - detailOffset), Math.max(0, contentRows - baseRows));
      return (
        <Box flexDirection="column" marginTop={leadingRows} marginLeft={1} width={Math.max(1, width - 1)}>
          {baseRows ? <Text color={theme.dim}>{renderSelectedLines(wrapDisplayTextWindow(base, baseWidth, baseOffset, baseRows, line), baseRow + baseOffset, selection, theme.focus)}</Text> : null}
          {detailRows ? (
            <Box marginLeft={1} paddingLeft={1} borderLeft borderStyle="single" borderTop={false} borderRight={false} borderBottom={false} borderColor={theme.border} width={Math.max(10, width - 3)}>
              <Text color={theme.dim}>{renderSelectedLines(wrapDisplayTextWindow(detail, detailWidth, detailOffset, detailRows, line), baseRow + baseTotal + detailOffset, selection, theme.focus)}</Text>
            </Box>
          ) : null}
        </Box>
      );
    }

    if (isQuestionTranscriptLine(line)) {
      const qRows = questionDisplayLines(line.text, width);
      const qOffset = Math.min(contentOffset, qRows.length);
      const qVisible = qRows.slice(qOffset, qOffset + contentRows);
      const trailingGap = padAfter > 0 && rowWindow.offset + rowWindow.rows >= rowWindow.totalRows ? padAfter : 0;
      return (
        <Box flexDirection="column" marginTop={leadingRows} marginBottom={trailingGap} width={width}>
          {qVisible.map((row, idx) => (
            <Box key={idx} width={width}>
              <Text wrap="truncate-end">
                {row.kind === "question" ? (
                  <>
                    <Text color={theme.accent} bold>{row.first ? "? " : "  "}</Text>
                    <Text color={theme.foreground}>{renderSelectionSpan(row.text, selectionSpanForRow(selection, baseRow + qOffset + idx), theme.focus)}</Text>
                  </>
                ) : row.kind === "answer" ? (
                  <>
                    <Text color={theme.success} bold>{row.first ? "  ✓ " : "    "}</Text>
                    <Text color={theme.foreground}>{renderSelectionSpan(row.text, selectionSpanForRow(selection, baseRow + qOffset + idx), theme.focus)}</Text>
                  </>
                ) : (
                  <Text color={theme.muted}>{"    "}{renderSelectionSpan(row.text, selectionSpanForRow(selection, baseRow + qOffset + idx), theme.focus)}</Text>
                )}
              </Text>
            </Box>
          ))}
        </Box>
      );
    }

    const safeSource = sanitizeDetailText(trimBlankLines(line.text));
    const prefix = line.role === "verify-actions" ? "◇ Weryfikacja " : "";
    const contentWidth = Math.max(1, width - (line.role === "verify-actions" ? 16 : 0));
    const totalRows = countWrappedDisplayText(safeSource, contentWidth, line);
    const sourceOffset = Math.min(contentOffset, totalRows);
    const rows = wrapDisplayTextWindow(safeSource, contentWidth, sourceOffset, contentRows, line);
    return (
      <Box gap={prefix && sourceOffset === 0 ? 1 : 0} marginTop={leadingRows} width={width}>
        {prefix && sourceOffset === 0 ? <Text color={theme.muted} bold>{prefix.trimEnd()}</Text> : null}
        <Text color={line.role === "verify-actions" ? theme.muted : theme.dim}>
          {renderSelectedLines(rows, baseRow + sourceOffset, selection, theme.focus)}
        </Text>
      </Box>
    );
  }
  const dividerLength = Math.max(20, Math.min(width - 4, 72));
  const displaySource = formatAcpContentSummary(line);

  return (
    <Box flexDirection="column" marginTop={baseRow} marginBottom={padAfter} width={width}>
      {line.role === "plan" || line.role === "handoff" || line.role === "debug" ? (
        <Box
          flexDirection="column"
          borderLeft
          borderStyle="single"
          borderTop={false}
          borderRight={false}
          borderBottom={false}
          borderColor={highlighted ? theme.focus : theme.accent}
          paddingLeft={1}
        >
          <Text color={highlighted ? theme.focus : theme.accent} bold>
            {expanded ? "▾" : "▸"}{" "}
            {line.role === "plan"
              ? "Execution plan"
              : line.role === "handoff"
                ? "Scout handoff · full report sent to completion"
                : "Local debug trace"}{" "}
            · Ctrl+O {expanded ? "collapse" : "expand"}
          </Text>
          {line.role === "plan" ? (() => {
            const normalized = trimBlankLines(line.text);
            const planLines = normalized.split("\n", 10);
            return (
              <>
                <MarkdownText owner={line} source={expanded ? normalized : planLines.slice(0, 9).join("\n")} width={Math.max(1, width - 2)} selection={selection} selectionRowOffset={baseRow + 1} baseDir={baseDir} />
                {!expanded && planLines.length > 9 ? <Text dimColor>More content folded · Ctrl+O to reveal</Text> : null}
              </>
            );
          })() : (
            <>
              <WrappedText
                text={expanded ? line.text : line.role === "handoff" ? handoffSummary(line.text) : trimBlankLines(line.text).split("\n")[0] ?? ""}
                width={Math.max(1, width - 2)}
                color={theme.muted}
                selection={selection}
                startRow={baseRow + 1}
              />
              {!expanded ? <Text dimColor>More content folded · Ctrl+O to reveal</Text> : null}
            </>
          )}
        </Box>
      ) : line.role === "you" ? (
        <Box gap={1} width={width}>
          <Box flexShrink={0}>
            <Text color={highlighted ? theme.focus : theme.primary} bold>
              ❯ You
            </Text>
          </Box>
          <Box flexGrow={1} flexShrink={1} flexDirection="column">
            <MarkdownText owner={line} source={displaySource} color={undefined} width={Math.max(1, width - 6)} selection={selection} selectionRowOffset={baseRow} baseDir={baseDir} />
            {line.attachments?.length ? <AttachmentChipRow attachments={line.attachments} width={Math.max(1, width - 6)} /> : null}
          </Box>
        </Box>
      ) : line.role === "verify-actions" ? (
        <Box marginLeft={1} paddingLeft={1} borderLeft borderStyle="round" borderColor={theme.accent} width={Math.max(10, width - 1)}>
          <Text color={theme.muted} bold>◇ Weryfikacja </Text>
          <Text color={theme.muted}>{renderSelectedLines(wrapDisplayText(sanitizeDetailText(trimBlankLines(line.text)), Math.max(10, width - 16), { allowOverflow: true }), baseRow, selection, theme.focus)}</Text>
          {line.action ? <Text color={theme.accent} bold> · [A] Zastosuj poprawki · użyj `v &lt;wiadomość&gt;` dla verifiera</Text> : null}
        </Box>
      ) : line.role === "codex" ? (
        <Box gap={1} width={width}>
          <Box flexShrink={0}>
            <Text color={highlighted ? theme.focus : theme.secondary} bold>
              ◆ Pace
            </Text>
          </Box>
          <Box flexGrow={1} flexShrink={1}>
            <MarkdownText owner={line} source={displaySource} width={Math.max(1, width - 7)} selection={selection} selectionRowOffset={baseRow} baseDir={baseDir} />
          </Box>
        </Box>
      ) : line.role === "side" ? (
        <Box gap={1} width={width}>
          <Box flexShrink={0}>
            <Text color={theme.accent} bold>
              ◇ Btw{" "}
            </Text>
          </Box>
          <Box flexGrow={1} flexShrink={1}>
            <MarkdownText owner={line} source={displaySource} color={theme.muted} width={Math.max(1, width - 7)} selection={selection} selectionRowOffset={baseRow} baseDir={baseDir} />
          </Box>
        </Box>
      ) : line.role === "divider" ? (
        <ThemedRule width={dividerLength} />
      ) : line.role === "meta" ? (() => {
        const metaText = sanitizeDetailText(trimBlankLines(line.text) + (line.detail ? (expanded ? " ▾" : " ▸") : ""));
        const metaRows = wrapDisplayText(metaText, Math.max(1, width - 1), { allowOverflow: true });
        return (
          <Box flexDirection="column" marginLeft={1} width={Math.max(1, width - 1)}>
            <Text color={theme.dim} wrap="wrap">
              {renderSelectedLines(metaRows, baseRow, selection, theme.focus)}
            </Text>
            {expanded && line.detail ? (
              <Box
                marginLeft={1}
                paddingLeft={1}
                borderLeft
                borderStyle="single"
                borderTop={false}
                borderRight={false}
                borderBottom={false}
                borderColor={theme.border}
                width={Math.max(10, width - 3)}
              >
                <WrappedText text={line.detail} width={Math.max(10, width - 5)} color={theme.dim} selection={selection} startRow={baseRow + metaRows.length} />
              </Box>
            ) : null}
          </Box>
        );
      })() : line.role === "artifact" ? (
        <ArtifactCard
          meta={line.artifact ?? parseArtifactLineFallback(line.text)}
          width={width}
          focused={highlighted}
          selected={Boolean(selection)}
          focusedActionIndex={focusedActionIndex}
        />
      ) : line.role === "error" ? (
        <Box gap={1} width={width}>
          <Box flexShrink={0}>
            <Text color={theme.error} bold>
              ✖ Pace:
            </Text>
          </Box>
          <Box flexGrow={1} flexShrink={1}>
            <MarkdownText owner={line} source={line.text} color={theme.error} width={Math.max(1, width - 8)} selection={selection} selectionRowOffset={baseRow} baseDir={baseDir} />
          </Box>
        </Box>
      ) : isQuestionTranscriptLine(line) ? (
        (() => {
          const qRows = questionDisplayLines(line.text, width);
          return (
            <Box flexDirection="column" width={width}>
              {qRows.map((row, idx) => (
                <Box key={idx} width={width}>
                  <Text wrap="truncate-end">
                    {row.kind === "question" ? (
                      <>
                        <Text color={theme.accent} bold>{row.first ? "? " : "  "}</Text>
                        <Text color={theme.foreground}>{renderSelectionSpan(row.text, selectionSpanForRow(selection, baseRow + idx), theme.focus)}</Text>
                      </>
                    ) : row.kind === "answer" ? (
                      <>
                        <Text color={theme.success} bold>{row.first ? "  ✓ " : "    "}</Text>
                        <Text color={theme.foreground}>{renderSelectionSpan(row.text, selectionSpanForRow(selection, baseRow + idx), theme.focus)}</Text>
                      </>
                    ) : (
                      <Text color={theme.muted}>{"    "}{renderSelectionSpan(row.text, selectionSpanForRow(selection, baseRow + idx), theme.focus)}</Text>
                    )}
                  </Text>
                </Box>
              ))}
            </Box>
          );
        })()
      ) : line.role === "system" ? (
        <Box gap={1} width={width}>
          <Box flexShrink={0}>
            <Text color={line.severity === "error" ? theme.error : line.severity === "warning" ? theme.warning : theme.accent} bold>
              ◆ System
            </Text>
          </Box>
          <Box flexGrow={1} flexShrink={1}>
            <WrappedText text={line.text} width={Math.max(1, width - 9)} color={theme.muted} selection={selection} startRow={baseRow} />
          </Box>
        </Box>
      ) : (
        <Box width={width}>
          <WrappedText text={line.text} width={Math.max(1, width)} color={theme.dim} selection={selection} startRow={baseRow} />
        </Box>
      )}
    </Box>
  );
}, (previous, next) => previous.line === next.line &&
  previous.width === next.width &&
  previous.expanded === next.expanded &&
  previous.highlighted === next.highlighted &&
  previous.focusedActionIndex === next.focusedActionIndex &&
  sameBlockSelection(previous.selection, next.selection) &&
  previous.rowWindow?.offset === next.rowWindow?.offset &&
  previous.rowWindow?.rows === next.rowWindow?.rows &&
  previous.rowWindow?.totalRows === next.rowWindow?.totalRows);

export function TranscriptBlocksView({
  blocks,
  outputsExpanded,
  detailsExpanded,
  livePreview = false,
  width = 80,
  tick,
  expandedActionKeys,
  focusedTargetKey,
  focusedArtifactActionIndex = 0,
  highlightedBlockKeys,
  activitySpacingRows = 1,
  baseDir,
  rowWindows,
  selectionView,
}: {
  blocks: readonly TranscriptBlock[];
  outputsExpanded: boolean;
  detailsExpanded: boolean;
  livePreview?: boolean;
  width?: number;
  tick?: number;
  expandedActionKeys?: ReadonlySet<string>;
  focusedTargetKey?: string;
  focusedArtifactActionIndex?: number;
  highlightedBlockKeys?: ReadonlySet<string>;
  activitySpacingRows?: number;
  baseDir?: string;
  rowWindows?: ReadonlyMap<string, {
    offset: number;
    rows: number;
    totalRows: number;
    activityItems?: readonly ActivityItemRowWindow[];
    activityToggleVisible?: boolean;
  }>;
  selectionView?: {
    order: ReadonlyMap<string, number>;
    norm: NormalizedSelection;
  };
}) {
  const expanded = outputsExpanded || detailsExpanded;
  const preview = livePreview && !expanded;

  return (
    <Box flexDirection="column" width={width}>
      {blocks.map((block, index) => {
        const rowWindow = rowWindows?.get(block.key);
        const selection = blockSelectionFor(selectionView, block.key);
        const child = block.kind === "header" ? (
          <Box key={block.key} flexDirection="column" marginBottom={1}>
            <HeaderLogo width={width} />
          </Box>
        ) : block.kind === "activity-group" ? (
          <ActivityGroupView
            key={block.key}
            group={block}
            width={width}
            outputsExpanded={outputsExpanded}
            detailsExpanded={detailsExpanded}
            livePreview={preview}
            tick={tick}
            expandedActionKeys={expandedActionKeys}
            focusedTargetKey={focusedTargetKey}
            activitySpacingRows={activitySpacingRows}
            selection={selection}
            rowWindow={rowWindow}
          />
        ) : (
          <EntryRow
            key={block.key}
            line={block.line}
            width={width}
            expanded={expanded || !!expandedActionKeys?.has(block.key)}
            highlighted={focusedTargetKey === block.key || !!highlightedBlockKeys?.has(block.key)}
            focusedActionIndex={focusedTargetKey === block.key ? focusedArtifactActionIndex : 0}
            padBefore={block.padBefore}
            padAfter={block.padAfter}
            baseDir={baseDir}
            selection={selection}
            rowWindow={rowWindow}
          />
        );
        return index === 0 && rowWindow && rowWindow.offset > 0 && block.kind === "header"
          ? <Box key={`window-${block.key}`} marginTop={-rowWindow.offset} width={width}>{child}</Box>
          : child;
      })}
    </Box>
  );
}

export function Transcript({
  lines,
  outputsExpanded,
  detailsExpanded,
  expandAllGroups = false,
  livePreview = false,
  width = 80,
  tick,
  expandedGroupKeys,
  expandedActionKeys,
  activitySpacingRows = 1,
  baseDir,
  maxRows,
  linesRevision,
  linesChangedFrom = 0,
}: {
  lines: Line[];
  outputsExpanded: boolean;
  detailsExpanded: boolean;
  expandAllGroups?: boolean;
  livePreview?: boolean;
  width?: number;
  tick?: number;
  expandedGroupKeys?: ReadonlySet<string>;
  expandedActionKeys?: ReadonlySet<string>;
  activitySpacingRows?: number;
  baseDir?: string;
  maxRows?: number;
  linesRevision?: number;
  linesChangedFrom?: number;
}) {
  const projectionCache = useRef(new TranscriptProjectionCache());
  const viewportCache = useRef(new TranscriptViewportCache());
  const lastProjection = useRef<{
    linesRevision: number;
    expandedGroupKeys?: ReadonlySet<string>;
    expandAllGroups: boolean;
    outputsExpanded: boolean;
    blocks: readonly TranscriptBlock[];
    revision: number;
    changedBlockIndex: number;
  } | undefined>(undefined);
  const projectionOptions = { expandedGroupKeys, expandAllGroups, outputsExpanded: outputsExpanded || detailsExpanded };
  let blocks: readonly TranscriptBlock[];
  let projectionRevision = 0;
  let changedBlockIndex = 0;
  if (maxRows !== undefined && linesRevision !== undefined) {
    const previous = lastProjection.current;
    if (previous?.linesRevision === linesRevision &&
      previous.expandedGroupKeys === expandedGroupKeys &&
      previous.expandAllGroups === expandAllGroups &&
      previous.outputsExpanded === projectionOptions.outputsExpanded) {
      blocks = previous.blocks;
      projectionRevision = previous.revision;
      changedBlockIndex = previous.changedBlockIndex;
    } else {
      const projection = projectionCache.current.project(lines, projectionOptions, linesChangedFrom);
      blocks = projection.blocks;
      projectionRevision = projection.revision;
      changedBlockIndex = projection.changedBlockIndex;
      lastProjection.current = {
        linesRevision,
        expandedGroupKeys,
        expandAllGroups,
        outputsExpanded: projectionOptions.outputsExpanded,
        blocks,
        revision: projection.revision,
        changedBlockIndex: projection.changedBlockIndex,
      };
    }
  } else {
    blocks = projectTranscript(lines, projectionOptions);
  }
  const slice = maxRows === undefined ? undefined : buildViewportSlice(blocks, width, maxRows, {
    autoFollow: true,
    anchorLineOffset: 0,
  }, {
    outputsExpanded,
    detailsExpanded,
    livePreview,
    expandedActionKeys,
    activitySpacingRows,
  }, linesRevision === undefined ? undefined : viewportCache.current, linesRevision === undefined ? undefined : projectionRevision, changedBlockIndex);
  const visibleBlocks = slice?.blocks.map(item => item.block) ?? blocks;
  const rowWindows = slice ? new Map(slice.blocks.map(item => [item.block.key, {
    offset: item.rowOffset ?? 0,
    rows: item.visibleRows ?? item.rowCount,
    totalRows: item.rowCount,
    activityItems: item.visibleActivityItems,
    activityToggleVisible: item.activityToggleVisible,
  }])) : undefined;
  return (
    <TranscriptBlocksView
      blocks={visibleBlocks}
      outputsExpanded={outputsExpanded}
      detailsExpanded={detailsExpanded}
      livePreview={livePreview}
      width={width}
      tick={tick}
      expandedActionKeys={expandedActionKeys}
      activitySpacingRows={activitySpacingRows}
      baseDir={baseDir}
      rowWindows={rowWindows}
    />
  );
}

function WrappedText({
  text,
  width,
  color,
  selection,
  startRow = 0,
}: {
  text: string;
  width: number;
  color?: string;
  selection?: BlockSelection;
  startRow?: number;
}) {
  const theme = useTheme();
  const safe = sanitizeDetailText(trimBlankLines(text));
  const lines = wrapDisplayText(safe, Math.max(1, width), { allowOverflow: true });
  return <Text color={color}>{renderSelectedLines(lines, startRow, selection, theme.focus)}</Text>;
}

function handoffSummary(text: string): string {
  try { return (JSON.parse(text) as { summary: string }).summary; } catch { return "Saved scout report"; }
}
