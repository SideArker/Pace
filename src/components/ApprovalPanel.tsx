import { useTheme } from "../shared/colors.js";
import { Box, Text } from "ink";
import type { Progress } from "../core/agent.js";
import { Dialog } from "../ui/primitives/Dialog.js";
import { displayCommand } from "./shell-runner.js";
import { wrapDisplayText } from "./display-wrap.js";

function fitConcise(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(1, maxChars));
  return `${text.slice(0, maxChars - 1)}…`;
}

/** Safe default selection: never preselect an allow_* option. */
export function safeDefaultApprovalOptionIndex(
  options?: readonly { optionId: string; name: string; kind: string }[],
): number {
  if (!options?.length) return -1;
  const rejectIndex = options.findIndex(option => option.kind.startsWith("reject_"));
  return rejectIndex >= 0 ? rejectIndex : -1;
}

export type ApprovalOptionSegment = {
  text: string;
  optionIndex: number;
};

export type ApprovalPanelLayout = {
  footerText: string;
  footerLines: string[];
  detailLines: string[];
  detailOffset: number;
  detailMaxOffset: number;
  optionRows: string[];
  optionRowIndexes: number[];
  optionSegments: ApprovalOptionSegment[][];
  truncateOptions: boolean;
  renderedRows: number;
};

/** Compute bounded ApprovalPanel rows so long commands, paths, reasons, and the selected option remain visible at constrained sizes. */
export function layoutApprovalPanel(
  approval: Extract<Progress, { kind: "approval" }>,
  width?: number,
  maxHeight?: number,
  detailOffset = 0,
  selectedOptionIndex?: number,
): ApprovalPanelLayout {
  const innerWidth = Math.max(8, (width ?? 80) - 4);
  const options = approval.options ?? [];
  const hasOptions = options.length > 0;
  const activeOption = selectedOptionIndex ?? safeDefaultApprovalOptionIndex(options);
  const showDivider = width !== undefined && (maxHeight === undefined || maxHeight >= 9);
  const fullFooter = hasOptions
    ? (activeOption < 0
      ? "None selected · ↑↓/1-N Choose · Enter Confirm · N Deny · PgUp/Dn Scroll"
      : "↑↓ Select · Enter Confirm · # Option · N Deny · PgUp/Dn Scroll · Esc×2 Stop")
    : "Y Allow · N Deny · ↑↓ Scroll · Tab Dock · Esc×2 Stop";
  const shortFooter = hasOptions
    ? (activeOption < 0 ? "↑↓/1-N choose · N deny" : "↑↓/# + Enter · N deny · Esc×2")
    : "Y allow · N deny · ↑↓ scroll";
  const useShortFooter = innerWidth < fullFooter.length && (innerWidth < 74 || (maxHeight !== undefined && maxHeight <= 14));
  const footerText = useShortFooter ? fitConcise(shortFooter, innerWidth) : fullFooter;
  const footerLines = maxHeight !== undefined && maxHeight <= 10
    ? [fitConcise(footerText, innerWidth)]
    : wrapDisplayText(footerText, innerWidth, { allowOverflow: true });
  const chromeRows = 3 + (showDivider ? 1 : 0) + footerLines.length;
  const contentBudget = maxHeight !== undefined ? Math.max(1, maxHeight - chromeRows) : Number.MAX_SAFE_INTEGER;

  let optionRows: string[] = [];
  let optionRowIndexes: number[] = [];
  let optionSegments: ApprovalOptionSegment[][] = [];
  let truncateOptions = false;

  if (options.length > 0) {
    const fullOptionLines: string[] = [];
    const fullOptionIndexes: number[] = [];
    options.forEach((option, index) => {
      const wrapped = wrapDisplayText(`${index + 1} ${option.name} · ${option.kind}`, Math.max(4, innerWidth - 2), { allowOverflow: true });
      wrapped.forEach(line => {
        fullOptionLines.push(line);
        fullOptionIndexes.push(index);
      });
    });
    const optionBudget = Math.max(0, contentBudget - 1);
    if (fullOptionLines.length <= optionBudget) {
      optionRows = fullOptionLines;
      optionRowIndexes = fullOptionIndexes;
      optionSegments = fullOptionLines.map((line, i) => [{ text: line, optionIndex: fullOptionIndexes[i]! }]);
    } else if (options.length <= optionBudget) {
      truncateOptions = true;
      optionRows = options.map((option, index) => fitConcise(`${index + 1} ${option.name} · ${option.kind}`, Math.max(4, innerWidth - 2)));
      optionRowIndexes = options.map((_, index) => index);
      optionSegments = optionRows.map((line, index) => [{ text: line, optionIndex: index }]);
    } else {
      truncateOptions = true;
      const optionRowBudget = Math.max(1, optionBudget);
      const perRow = Math.max(2, Math.ceil(options.length / optionRowBudget));
      const slotWidth = Math.floor((innerWidth - (perRow - 1) * 3) / perRow);
      const minReadableSlotWidth = 12;
      if (slotWidth >= minReadableSlotWidth) {
        const allChunkRows: { rowText: string; segments: ApprovalOptionSegment[]; containsActive: boolean }[] = [];
        for (let i = 0; i < options.length; i += perRow) {
          const chunk = options.slice(i, i + perRow).map((option, offset) => {
            const optIdx = i + offset;
            const marker = optIdx === activeOption ? "›" : "";
            return {
              text: fitConcise(`${marker}${optIdx + 1} ${option.name}`, slotWidth),
              optionIndex: optIdx,
            };
          });
          const joined: ApprovalOptionSegment[] = [];
          chunk.forEach((seg, idx) => {
            if (idx > 0) joined.push({ text: " · ", optionIndex: -1 });
            joined.push(seg);
          });
          allChunkRows.push({
            rowText: fitConcise(chunk.map(seg => seg.text).join(" · "), innerWidth),
            segments: joined,
            containsActive: chunk.some(seg => seg.optionIndex === activeOption),
          });
        }
        // Keep the row containing the active option visible even in ultra-compact terminals.
        let startRow = 0;
        if (allChunkRows.length > optionRowBudget) {
          const activeRow = allChunkRows.findIndex(r => r.containsActive);
          if (activeRow >= 0) {
            startRow = Math.max(0, Math.min(activeRow - Math.floor(optionRowBudget / 2), allChunkRows.length - optionRowBudget));
          }
        }
        const visibleChunks = allChunkRows.slice(startRow, startRow + optionRowBudget);
        optionRows = visibleChunks.map(r => r.rowText);
        optionRowIndexes = visibleChunks.map(r => (r.segments.find(s => s.optionIndex === activeOption)?.optionIndex ?? -1));
        optionSegments = visibleChunks.map(r => r.segments);
      } else {
        // Fallback when packed chunks cannot fit cleanly: show a scrolling window of full-width option rows centered on the selected option.
        const focusIdx = activeOption >= 0 ? activeOption : 0;
        const startIdx = Math.max(0, Math.min(focusIdx - Math.floor(optionRowBudget / 2), Math.max(0, options.length - optionRowBudget)));
        const slice = options.slice(startIdx, startIdx + optionRowBudget);
        const rowWidth = Math.max(4, innerWidth - 2);
        optionRows = slice.map((option, offset) => {
          const optIdx = startIdx + offset;
          return fitConcise(`${optIdx + 1} ${option.name} · ${option.kind}`, rowWidth);
        });
        optionRowIndexes = slice.map((_, offset) => startIdx + offset);
        optionSegments = optionRows.map((line, offset) => [{ text: line, optionIndex: startIdx + offset }]);
      }
    }
  }

  const operation = displayCommand(approval.command);
  const operationLines = wrapDisplayText(operation, innerWidth, { allowOverflow: true });
  const allDetails = [
    ...(operationLines.length === 1 && `Operation: ${operation}`.length <= innerWidth
      ? [`Operation: ${operation}`]
      : [fitConcise(`Operation: ${operation}`, innerWidth), ...operationLines]),
    ...(approval.cwd?.trim() ? wrapDisplayText(`in ${approval.cwd}`, innerWidth, { allowOverflow: true }) : []),
    ...(approval.reason?.trim() ? approval.reason.split(/\r?\n/).flatMap(line => wrapDisplayText(line, innerWidth, { allowOverflow: true })) : []),
    ...(options.length && truncateOptions ? ["Available choices:", ...options.flatMap((option, index) =>
      wrapDisplayText(`${index + 1} ${option.name} · ${option.kind}`, innerWidth, { allowOverflow: true }),
    )] : []),
  ];
  const detailBudget = Math.max(1, contentBudget - optionRows.length);
  const detailMaxOffset = Math.max(0, allDetails.length - detailBudget);
  const boundedOffset = Math.max(0, Math.min(detailOffset, detailMaxOffset));
  const detailLines = allDetails.slice(boundedOffset, boundedOffset + detailBudget);
  const detailStatus = detailMaxOffset > 0
    ? ` · ${boundedOffset + 1}-${Math.min(allDetails.length, boundedOffset + detailBudget)}/${allDetails.length}`
    : "";
  const footerTextWithStatus = fitConcise(`${footerText}${detailStatus}`, innerWidth);
  const visibleFooterLines = maxHeight !== undefined && maxHeight <= 10
    ? [footerTextWithStatus]
    : wrapDisplayText(footerTextWithStatus, innerWidth, { allowOverflow: true });

  return {
    footerText,
    footerLines: visibleFooterLines,
    detailLines,
    detailOffset: boundedOffset,
    detailMaxOffset,
    optionRows,
    optionRowIndexes,
    optionSegments,
    truncateOptions,
    renderedRows: 3 + (showDivider ? 1 : 0) + visibleFooterLines.length + detailLines.length + optionRows.length,
  };
}

export function measureApprovalDialogHeight(
  approval: Extract<Progress, { kind: "approval" }>,
  width?: number,
  maxHeight?: number,
  selectedOptionIndex?: number,
): number {
  return layoutApprovalPanel(approval, width, maxHeight, 0, selectedOptionIndex).renderedRows;
}

export function ApprovalPanel({
  approval,
  width,
  maxHeight,
  detailOffset = 0,
  selectedOptionIndex,
}: {
  approval: Extract<Progress, { kind: "approval" }>;
  width?: number;
  maxHeight?: number;
  detailOffset?: number;
  selectedOptionIndex?: number;
}) {
  const theme = useTheme();
  const activeOption = selectedOptionIndex ?? safeDefaultApprovalOptionIndex(approval.options);
  const layout = layoutApprovalPanel(approval, width, maxHeight, detailOffset, activeOption);
  const showDivider = width !== undefined && (maxHeight === undefined || maxHeight >= 9);
  return (
    <Dialog
      title="Approval required"
      tone="warning"
      width={width}
      maxHeight={maxHeight}
      showClose
      divider={showDivider}
      footer={<Text color={theme.warning} wrap={maxHeight !== undefined && maxHeight <= 10 ? "truncate-end" : undefined}>{layout.footerLines.join("\n")}</Text>}
    >
      {layout.detailLines.map((line, index) => (
        <Text key={`detail-${layout.detailOffset}-${index}`} wrap="truncate-end">{line}</Text>
      ))}
      {layout.optionRows.length ? (
        <Box flexDirection="column">
          {layout.optionSegments.map((segments, index) => {
            if (segments.length === 1 && segments[0]!.optionIndex >= 0) {
              const optionIdx = segments[0]!.optionIndex;
              const option = approval.options?.[optionIdx];
              const selected = optionIdx === activeOption;
              const isReject = Boolean(option?.kind.startsWith("reject_"));
              return (
                <Text
                  key={`opt-${index}`}
                  color={selected ? (isReject ? theme.error : theme.primary) : isReject ? theme.error : undefined}
                  bold={selected}
                  wrap={layout.truncateOptions ? "truncate-end" : undefined}
                >
                  {selected ? "› " : "  "}{segments[0]!.text}
                </Text>
              );
            }
            return (
              <Text key={`opt-${index}`} wrap="truncate-end">
                {segments.map((seg, segIdx) => {
                  const option = seg.optionIndex >= 0 ? approval.options?.[seg.optionIndex] : undefined;
                  const selected = seg.optionIndex >= 0 && seg.optionIndex === activeOption;
                  const isReject = Boolean(option?.kind.startsWith("reject_"));
                  return (
                    <Text
                      key={segIdx}
                      color={selected ? (isReject ? theme.error : theme.primary) : isReject ? theme.error : undefined}
                      bold={selected}
                    >
                      {seg.text}
                    </Text>
                  );
                })}
              </Text>
            );
          })}
        </Box>
      ) : null}
    </Dialog>
  );
}
