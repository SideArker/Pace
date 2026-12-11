import { useTheme } from "../shared/colors.js";
import { Box, Text } from "ink";
import { agentLabel } from "../shared/agents.js";
import type { Route, UsageDisplayConfig } from "../shared/types.js";
import {
  DEFAULT_USAGE_MAX_BARS,
  formatCompactReset,
  selectUsageBars,
  type AgentUsage,
  type UsageBarEntry,
  type UsageLimits,
} from "../integrations/usage.js";

const TWO_COLUMN_USAGE_MIN_WIDTH = 76;

export function usageBarMaxBars(width?: number, height?: number, configuredMax = DEFAULT_USAGE_MAX_BARS): number {
  if (height !== undefined && height < 22 && (width === undefined || width < TWO_COLUMN_USAGE_MIN_WIDTH)) {
    return Math.min(configuredMax, 2);
  }
  return configuredMax;
}

function MeterRow({
  bar,
  colWidth,
  labelWidth,
}: {
  bar: UsageBarEntry;
  colWidth: number;
  labelWidth: number;
}) {
  const theme = useTheme();
  const labelText = `[${bar.shortLabel}]`.padEnd(labelWidth);
  const pctText = `${bar.remainingPercent.toFixed(0)}% left`;
  const usedText = `(${bar.usedPercent.toFixed(0)}% used)`;
  const reset = formatCompactReset(bar.window);
  const resetText = reset ? `· ${reset}` : "";
  const barColor = bar.remainingPercent < 10 ? theme.error : bar.remainingPercent < 25 ? theme.warning : theme.success;

  const baseCost = labelText.length + 1 + pctText.length;
  const showUsed = colWidth >= 52 && colWidth - baseCost - (usedText.length + 1) - (resetText ? resetText.length + 1 : 0) >= 8;
  const usedCost = showUsed ? usedText.length + 1 : 0;
  const showReset = !!resetText && colWidth - baseCost - usedCost - (resetText.length + 1) >= 6;
  const resetCost = showReset ? resetText.length + 1 : 0;

  const availableForBar = colWidth - baseCost - usedCost - resetCost - 1;
  const barWidth = availableForBar >= 4 ? Math.min(20, availableForBar) : 0;
  const blocks = barWidth > 0 ? Math.round((bar.remainingPercent / 100) * barWidth) : 0;
  const empty = Math.max(0, barWidth - blocks);

  return (
    <Box width={colWidth} overflowX="hidden">
      <Text wrap="truncate-end">
        <Text color={theme.muted} bold>{labelText}</Text>
        {barWidth > 0 ? (
          <>
            {" "}
            <Text color={barColor}>{"█".repeat(blocks)}</Text>
            <Text color={theme.border}>{"░".repeat(empty)}</Text>
          </>
        ) : null}
        {" "}
        <Text color={barColor} bold>{pctText}</Text>
        {showUsed ? <Text color={theme.dim}> {usedText}</Text> : null}
        {showReset ? <Text color={theme.muted}> {resetText}</Text> : null}
      </Text>
    </Box>
  );
}

type GroupBlock =
  | { kind: "bars"; id: string; title: string; stale: boolean; bars: UsageBarEntry[] }
  | { kind: "error"; id: string; title: string; message: string }
  | { kind: "empty"; id: string; title: string; message: string };

function buildGroupBlocks(
  readings: readonly AgentUsage[],
  bars: readonly UsageBarEntry[],
): GroupBlock[] {
  const blocks: GroupBlock[] = [];
  const byGroup = new Map<string, { title: string; stale: boolean; bars: UsageBarEntry[] }>();
  for (const bar of bars) {
    const id = `${bar.agent}:${bar.group}`;
    let entry = byGroup.get(id);
    if (!entry) {
      entry = { title: `${bar.groupLabel} Usage`, stale: bar.stale, bars: [] };
      byGroup.set(id, entry);
    }
    entry.bars.push(bar);
  }
  for (const [id, entry] of byGroup) {
    blocks.push({ kind: "bars", id, title: entry.title, stale: entry.stale, bars: entry.bars });
  }
  for (const reading of readings) {
    const hasBars = bars.some(bar => bar.agent === reading.agent);
    if (hasBars) continue;
    const title = `${agentLabel(reading.agent)} Usage`;
    if (reading.error) {
      blocks.push({ kind: "error", id: `error:${reading.agent}`, title, message: reading.error });
    } else if (!(reading.limits?.windows?.length || reading.limits?.primary || reading.limits?.secondary)) {
      blocks.push({
        kind: "empty",
        id: `empty:${reading.agent}`,
        title,
        message: reading.limits ? "Account limits unavailable" : "Loading usage…",
      });
    }
  }
  return blocks;
}

function GroupSection({ block, colWidth }: { block: GroupBlock; colWidth: number }) {
  const theme = useTheme();
  if (block.kind === "bars") {
    const labelWidth = Math.max(4, ...block.bars.map(bar => bar.shortLabel.length + 2));
    return (
      <Box flexDirection="column" width={colWidth}>
        <Text wrap="truncate-end">
          <Text color={theme.secondary} bold>◈ {block.title}</Text>
          {block.stale ? <Text color={theme.dim}> · cached</Text> : null}
        </Text>
        {block.bars.map(bar => (
          <MeterRow key={bar.key} bar={bar} colWidth={colWidth} labelWidth={labelWidth} />
        ))}
      </Box>
    );
  }
  return (
    <Box flexDirection="column" width={colWidth}>
      <Text color={theme.secondary} bold wrap="truncate-end">◈ {block.title}</Text>
      <Text color={theme.dim} wrap="truncate-end">{block.message}</Text>
    </Box>
  );
}

export function UsageBar({
  providers,
  limits,
  error,
  width,
  height,
  display,
  activeRoute,
  marginTop = 0,
}: {
  providers?: AgentUsage[];
  limits?: UsageLimits;
  error?: string;
  width?: number;
  height?: number;
  display?: UsageDisplayConfig;
  activeRoute?: Pick<Route, "agent" | "model">;
  marginTop?: number;
}) {
  const theme = useTheme();
  if (display?.mode === "off") return null;

  const readings: AgentUsage[] = providers ?? [{ agent: "codex", limits, error }];
  const maxBars = usageBarMaxBars(width, height, display?.maxBars ?? DEFAULT_USAGE_MAX_BARS);
  const selected = selectUsageBars(readings, { display, activeRoute, maxBars });
  const blocks = buildGroupBlocks(readings, selected.bars);
  const innerWidth = Math.max(16, (width ?? 80) - 4);
  const twoColumn = innerWidth >= TWO_COLUMN_USAGE_MIN_WIDTH - 4 && blocks.length >= 2;
  const colGap = 2;
  const colWidth = twoColumn ? Math.floor((innerWidth - colGap) / 2) : innerWidth;

  const rows: GroupBlock[][] = [];
  if (twoColumn) {
    for (let index = 0; index < blocks.length; index += 2) {
      rows.push(blocks.slice(index, index + 2));
    }
  } else {
    for (const block of blocks) rows.push([block]);
  }

  const footerText = selected.hiddenCount > 0
    ? innerWidth < 38
      ? `${selected.bars.length}/${selected.allBars.length} · /usage`
      : `${selected.mode === "pinned" ? "Pinned" : "Smart"} · ${selected.bars.length}/${selected.allBars.length} shown · /usage`
    : undefined;

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.border} paddingX={1} width={width} marginTop={marginTop}>
      {rows.map((row, rowIndex) =>
        row.length === 2 ? (
          <Box key={rowIndex} flexDirection="row" width={innerWidth} gap={colGap}>
            <GroupSection block={row[0]!} colWidth={colWidth} />
            <GroupSection block={row[1]!} colWidth={innerWidth - colWidth - colGap} />
          </Box>
        ) : (
          <GroupSection key={row[0]!.id} block={row[0]!} colWidth={innerWidth} />
        ),
      )}
      {providers?.length === 0 ? <Text color={theme.dim} wrap="truncate-end">No installed agents; check /agents</Text> : null}
      {footerText ? <Text color={theme.dim} wrap="truncate-end">{footerText}</Text> : null}
    </Box>
  );
}
