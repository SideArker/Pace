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

export type ApprovalPanelLayout = {
  footerText: string;
  footerLines: string[];
  detailLines: string[];
  detailOffset: number;
  detailMaxOffset: number;
  optionRows: string[];
  optionRowIndexes: number[];
  truncateOptions: boolean;
  renderedRows: number;
};

/** Compute bounded ApprovalPanel rows so long commands, paths, reasons, and options remain visible at constrained sizes. */
export function layoutApprovalPanel(
  approval: Extract<Progress, { kind: "approval" }>,
  width?: number,
  maxHeight?: number,
  detailOffset = 0,
): ApprovalPanelLayout {
  const innerWidth = Math.max(8, (width ?? 80) - 4);
  const hasOptions = !!approval.options?.length;
  const showDivider = width !== undefined && (maxHeight === undefined || maxHeight >= 9);
  const fullFooter = hasOptions
    ? "↑↓ Select · Enter Confirm · # Option · N Deny · PgUp/Dn Scroll · Esc×2 Stop"
    : "Y Allow · N Deny · ↑↓ Scroll · Tab Dock · Esc×2 Stop";
  const shortFooter = hasOptions
    ? "↑↓/Option # + Enter · N deny · Esc×2"
    : "Y allow · N deny · ↑↓ scroll";
  const useShortFooter = innerWidth < fullFooter.length && (innerWidth < 68 || (maxHeight !== undefined && maxHeight <= 14));
  const footerText = useShortFooter ? fitConcise(shortFooter, innerWidth) : fullFooter;
  const footerLines = maxHeight !== undefined && maxHeight <= 10
    ? [fitConcise(footerText, innerWidth)]
    : wrapDisplayText(footerText, innerWidth, { allowOverflow: true });
  const chromeRows = 3 + (showDivider ? 1 : 0) + footerLines.length;
  const contentBudget = maxHeight !== undefined ? Math.max(1, maxHeight - chromeRows) : Number.MAX_SAFE_INTEGER;

  const options = approval.options ?? [];
  let optionRows: string[] = [];
  let optionRowIndexes: number[] = [];
  let truncateOptions = false;

  if (options.length > 0) {
    const fullOptionLines: string[] = [];
    const fullOptionIndexes: number[] = [];
    options.forEach((option, index) => {
      const wrapped = wrapDisplayText(`${index + 1} ${option.name} · ${option.kind}`, innerWidth - 2, { allowOverflow: true });
      wrapped.forEach(line => {
        fullOptionLines.push(line);
        fullOptionIndexes.push(index);
      });
    });
    const optionBudget = Math.max(0, contentBudget - 1);
    if (fullOptionLines.length <= optionBudget) {
      optionRows = fullOptionLines;
      optionRowIndexes = fullOptionIndexes;
    } else if (options.length <= optionBudget) {
      truncateOptions = true;
      optionRows = options.map((option, index) => fitConcise(`${index + 1} ${option.name} · ${option.kind}`, innerWidth - 2));
      optionRowIndexes = options.map((_, index) => index);
    } else {
      truncateOptions = true;
      const optionRowBudget = Math.max(1, optionBudget);
      const perRow = Math.max(2, Math.ceil(options.length / optionRowBudget));
      const slotWidth = Math.max(6, Math.floor((innerWidth - (perRow - 1) * 3) / perRow));
      for (let i = 0; i < options.length; i += perRow) {
        const chunk = options.slice(i, i + perRow).map((option, offset) =>
          fitConcise(`${i + offset + 1} ${option.name}`, slotWidth),
        );
        optionRows.push(fitConcise(chunk.join(" · "), innerWidth));
        optionRowIndexes.push(-1);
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
    truncateOptions,
    renderedRows: 3 + (showDivider ? 1 : 0) + visibleFooterLines.length + detailLines.length + optionRows.length,
  };
}

export function measureApprovalDialogHeight(
  approval: Extract<Progress, { kind: "approval" }>,
  width?: number,
  maxHeight?: number,
): number {
  return layoutApprovalPanel(approval, width, maxHeight).renderedRows;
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
  const layout = layoutApprovalPanel(approval, width, maxHeight, detailOffset);
  const showDivider = width !== undefined && (maxHeight === undefined || maxHeight >= 9);
  const activeOption = selectedOptionIndex ?? safeDefaultApprovalOptionIndex(approval.options);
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
          {layout.optionRows.map((row, index) => {
            const optionIdx = layout.optionRowIndexes[index] ?? -1;
            const option = optionIdx >= 0 ? approval.options?.[optionIdx] : undefined;
            const selected = optionIdx >= 0 && optionIdx === activeOption;
            const isReject = Boolean(option?.kind.startsWith("reject_"));
            const marker = optionIdx >= 0 ? (selected ? "› " : "  ") : "";
            return (
              <Text
                key={`opt-${index}`}
                color={selected ? (isReject ? theme.error : theme.primary) : isReject ? theme.error : undefined}
                bold={selected}
                wrap={layout.truncateOptions ? "truncate-end" : undefined}
              >
                {marker}{row}
              </Text>
            );
          })}
        </Box>
      ) : null}
    </Dialog>
  );
}
