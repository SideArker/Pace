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

export type ApprovalPanelLayout = {
  footerText: string;
  footerLines: string[];
  detailLines: string[];
  detailOffset: number;
  detailMaxOffset: number;
  optionRows: string[];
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
  const fullFooter = hasOptions
    ? "Type option #, Enter confirms · N deny · ↑↓ inspect · Tab dock · Esc×2 stop"
    : "Y allow · N deny · ↑↓ inspect · Tab dock · Esc×2 stop";
  const shortFooter = hasOptions
    ? "Option # + Enter · N deny · ↑↓ inspect"
    : "Y allow · N deny · ↑↓ inspect";
  const useShortFooter = innerWidth < fullFooter.length && (innerWidth < 56 || (maxHeight !== undefined && maxHeight <= 14));
  const footerText = useShortFooter ? fitConcise(shortFooter, innerWidth) : fullFooter;
  const footerLines = maxHeight !== undefined && maxHeight <= 10
    ? [fitConcise(footerText, innerWidth)]
    : wrapDisplayText(footerText, innerWidth, { allowOverflow: true });
  const chromeRows = 3 + footerLines.length;
  const contentBudget = maxHeight !== undefined ? Math.max(1, maxHeight - chromeRows) : Number.MAX_SAFE_INTEGER;

  const options = approval.options ?? [];
  let optionRows: string[] = [];
  let truncateOptions = false;

  if (options.length > 0) {
    const fullOptionLines = options.flatMap((option, index) =>
      wrapDisplayText(`${index + 1} ${option.name} · ${option.kind}`, innerWidth, { allowOverflow: true }),
    );
    const optionBudget = Math.max(0, contentBudget - 1);
    if (fullOptionLines.length <= optionBudget) {
      optionRows = fullOptionLines;
    } else if (options.length <= optionBudget) {
      truncateOptions = true;
      optionRows = options.map((option, index) => fitConcise(`${index + 1} ${option.name} · ${option.kind}`, innerWidth));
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
      }
    }
  }

  const operation = displayCommand(approval.command);
  const allDetails = [
    fitConcise(`Operation: ${operation}`, innerWidth),
    ...wrapDisplayText(operation, innerWidth, { allowOverflow: true }),
    ...(approval.cwd?.trim() ? wrapDisplayText(`in ${approval.cwd}`, innerWidth, { allowOverflow: true }) : []),
    ...(approval.reason?.trim() ? approval.reason.split(/\r?\n/).flatMap(line => wrapDisplayText(line, innerWidth, { allowOverflow: true })) : []),
    ...(options.length ? ["Available choices:", ...options.flatMap((option, index) =>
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
    truncateOptions,
    renderedRows: 3 + visibleFooterLines.length + detailLines.length + optionRows.length,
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
}: {
  approval: Extract<Progress, { kind: "approval" }>;
  width?: number;
  maxHeight?: number;
  detailOffset?: number;
}) {
  const theme = useTheme();
  const layout = layoutApprovalPanel(approval, width, maxHeight, detailOffset);
  return (
    <Dialog
      title="Approval required"
      tone="warning"
      width={width}
      maxHeight={maxHeight}
      footer={<Text color={theme.warning} wrap={maxHeight !== undefined && maxHeight <= 10 ? "truncate-end" : undefined}>{layout.footerLines.join("\n")}</Text>}
    >
      {layout.detailLines.map((line, index) => (
        <Text key={`detail-${layout.detailOffset}-${index}`} wrap="truncate-end">{line}</Text>
      ))}
      {layout.optionRows.length ? (
        <Box flexDirection="column">
          {layout.optionRows.map((row, index) => (
            <Text key={`opt-${index}`} wrap={layout.truncateOptions ? "truncate-end" : undefined}>{row}</Text>
          ))}
        </Box>
      ) : null}
    </Dialog>
  );
}
