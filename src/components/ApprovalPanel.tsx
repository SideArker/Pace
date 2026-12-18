import { useTheme } from "../shared/colors.js";
import { Box, Text } from "ink";
import type { Progress } from "../core/agent.js";
import { Dialog } from "../ui/primitives/Dialog.js";
import { displayCommand } from "./shell-runner.js";
import { wrapDisplayText } from "./display-wrap.js";

function clipWrappedLines(lines: readonly string[], limit: number, width: number): string[] {
  if (limit <= 0 || !lines.length) return [];
  if (lines.length <= limit) return [...lines];
  const sliced = lines.slice(0, limit);
  const last = sliced[limit - 1] ?? "";
  const capped = last.length >= width ? last.slice(0, Math.max(1, width - 1)) : last;
  sliced[limit - 1] = `${capped.replace(/…$/, "")}…`;
  return sliced;
}

function fitConcise(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(1, maxChars));
  return `${text.slice(0, maxChars - 1)}…`;
}

export type ApprovalPanelLayout = {
  footerText: string;
  footerLines: string[];
  commandLines: string[];
  cwdLines: string[];
  reasonLines: string[];
  optionRows: string[];
  truncateOptions: boolean;
  renderedRows: number;
};

/** Compute bounded ApprovalPanel rows so long commands, paths, reasons, and options remain visible at constrained sizes. */
export function layoutApprovalPanel(
  approval: Extract<Progress, { kind: "approval" }>,
  width?: number,
  maxHeight?: number,
): ApprovalPanelLayout {
  const innerWidth = Math.max(8, (width ?? 80) - 4);
  const hasOptions = !!approval.options?.length;
  const fullFooter = hasOptions
    ? "Choose a numbered option · N cancel request · Esc twice cancel turn"
    : "Y approve once · N decline · Esc twice to cancel turn";
  const shortFooter = hasOptions
    ? "1-N pick · N deny · Esc×2 stop"
    : "Y allow · N deny · Esc×2 stop";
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
    if (fullOptionLines.length + 1 <= contentBudget) {
      optionRows = fullOptionLines;
    } else if (options.length + 1 <= contentBudget) {
      truncateOptions = true;
      optionRows = options.map((option, index) => fitConcise(`${index + 1} ${option.name} · ${option.kind}`, innerWidth));
    } else {
      truncateOptions = true;
      const optionRowBudget = Math.max(1, contentBudget - 1);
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

  const contextBudget = Math.max(contentBudget - optionRows.length, optionRows.length === 0 ? 1 : 0);
  const commandAll = wrapDisplayText(displayCommand(approval.command), innerWidth, { allowOverflow: true });
  const cwdAll = approval.cwd?.trim() ? wrapDisplayText(`in ${approval.cwd}`, innerWidth, { allowOverflow: true }) : [];
  const reasonAll = approval.reason?.trim()
    ? approval.reason.split(/\r?\n/).flatMap(line => wrapDisplayText(line, innerWidth, { allowOverflow: true }))
    : [];

  let remaining = contextBudget;
  const cmdMin = Math.min(commandAll.length, 1);
  const reasonMin = reasonAll.length && remaining - cmdMin >= 1 ? 1 : 0;
  const cwdMin = cwdAll.length && remaining - cmdMin - reasonMin >= 1 ? 1 : 0;

  let cmdCount = cmdMin;
  let reasonCount = reasonMin;
  let cwdCount = cwdMin;
  remaining -= cmdCount + reasonCount + cwdCount;

  const cmdExtra = Math.min(commandAll.length - cmdCount, remaining);
  cmdCount += cmdExtra;
  remaining -= cmdExtra;

  const reasonExtra = Math.min(reasonAll.length - reasonCount, remaining);
  reasonCount += reasonExtra;
  remaining -= reasonExtra;

  const cwdExtra = Math.min(cwdAll.length - cwdCount, remaining);
  cwdCount += cwdExtra;

  const commandLines = clipWrappedLines(commandAll, cmdCount, innerWidth);
  const cwdLines = clipWrappedLines(cwdAll, cwdCount, innerWidth);
  const reasonLines = clipWrappedLines(reasonAll, reasonCount, innerWidth);

  return {
    footerText,
    footerLines,
    commandLines,
    cwdLines,
    reasonLines,
    optionRows,
    truncateOptions,
    renderedRows: chromeRows + commandLines.length + cwdLines.length + reasonLines.length + optionRows.length,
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
}: {
  approval: Extract<Progress, { kind: "approval" }>;
  width?: number;
  maxHeight?: number;
}) {
  const theme = useTheme();
  const layout = layoutApprovalPanel(approval, width, maxHeight);
  return (
    <Dialog
      title="Approval required"
      tone="warning"
      width={width}
      maxHeight={maxHeight}
      footer={<Text color={theme.warning} wrap={maxHeight !== undefined && maxHeight <= 10 ? "truncate-end" : undefined}>{layout.footerLines.join("\n")}</Text>}
    >
      {layout.commandLines.map((line, index) => (
        <Text key={`cmd-${index}`} wrap="truncate-end">{line}</Text>
      ))}
      {layout.cwdLines.map((line, index) => (
        <Text key={`cwd-${index}`} dimColor wrap="truncate-end">{line}</Text>
      ))}
      {layout.reasonLines.map((line, index) => (
        <Text key={`reason-${index}`} dimColor wrap="truncate-end">{line}</Text>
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
