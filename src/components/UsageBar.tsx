import { memo } from "react";
import { useTheme } from "../shared/colors.js";
import { Box, Text } from "ink";
import { agentLabel } from "../shared/agents.js";
import type { Route, UsageDisplayConfig } from "../shared/types.js";
import {
  flattenUsageBars,
  formatCompactReset,
  selectUsageBars,
  type AgentUsage,
  type UsageBarEntry,
  type UsageLimits,
} from "../integrations/usage.js";

function estimateUsageBlocksRows(
  blocks: readonly GroupBlock[],
  groupGap: number,
  includeFooter: boolean,
  innerBudget?: number,
): number {
  const contentRows = blocks.reduce(
    (sum, block, index) => sum + (index > 0 ? groupGap : 0) + (block.kind === "bars" ? 1 + block.bars.length : 2),
    0,
  );
  const footerRows = includeFooter && (innerBudget === undefined || innerBudget >= 3) ? 1 : 0;
  return 2 + contentRows + footerRows;
}

export type ResolvedUsageLayout = {
  selected: ReturnType<typeof selectUsageBars>;
  blocks: GroupBlock[];
  groupGap: 0 | 1;
  shownBars: number;
  hiddenByHeight: boolean;
  estimatedRows: number;
};

export function resolveUsageLayout(
  readings: readonly AgentUsage[],
  options?: {
    width?: number;
    height?: number;
    display?: UsageDisplayConfig;
    activeRoute?: Pick<Route, "agent" | "model">;
  },
): ResolvedUsageLayout {
  const display = options?.display;
  const activeRoute = options?.activeRoute;
  const height = options?.height;
  const isPinned = display?.mode === "pinned" && !!display.pinned?.length;
  const allBarCount = flattenUsageBars(readings).length;
  const configuredMax = isPinned
    ? Math.max(1, Math.min(display!.pinned!.length, display!.maxBars ?? display!.pinned!.length))
    : (display?.maxBars ?? Math.max(1, allBarCount));

  const probe = selectUsageBars(readings, { display, activeRoute, maxBars: configuredMax });
  const maxCandidate = Math.max(1, Math.min(configuredMax, probe.bars.length || configuredMax));

  if (height === undefined) {
    const blocks = buildGroupBlocks(readings, probe.bars);
    const groupGap: 0 | 1 = 1;
    const shownBars = blocks.reduce((sum, block) => sum + (block.kind === "bars" ? block.bars.length : 0), 0);
    return {
      selected: probe,
      blocks,
      groupGap,
      shownBars,
      hiddenByHeight: false,
      estimatedRows: estimateUsageBlocksRows(blocks, groupGap, probe.hiddenCount > 0) + (readings.length === 0 ? 1 : 0),
    };
  }

  const innerBudget = Math.max(1, height - 2);
  // Prefer showing the most bars that fit; for a given bar count, keep 1 blank row between groups when space permits.
  for (let k = maxCandidate; k >= 1; k--) {
    const candidate = k === maxCandidate ? probe : selectUsageBars(readings, { display, activeRoute, maxBars: k });
    const candidateBlocks = buildGroupBlocks(readings, candidate.bars);
    const includeFooter = candidate.hiddenCount > 0 && innerBudget >= 3;
    for (const gap of [1, 0] as const) {
      const totalRows = estimateUsageBlocksRows(candidateBlocks, gap, includeFooter, innerBudget) + (readings.length === 0 ? 1 : 0);
      if (totalRows <= height) {
        const shownBars = candidateBlocks.reduce((sum, block) => sum + (block.kind === "bars" ? block.bars.length : 0), 0);
        return {
          selected: candidate,
          blocks: candidateBlocks,
          groupGap: gap,
          shownBars,
          hiddenByHeight: candidate.bars.length < probe.bars.length,
          estimatedRows: totalRows,
        };
      }
    }
  }

  const fallback = selectUsageBars(readings, { display, activeRoute, maxBars: 1 });
  const fallbackBlocks = buildGroupBlocks(readings, fallback.bars);
  const shownBars = fallbackBlocks.reduce((sum, block) => sum + (block.kind === "bars" ? block.bars.length : 0), 0);
  return {
    selected: fallback,
    blocks: fallbackBlocks,
    groupGap: 0,
    shownBars,
    hiddenByHeight: fallback.bars.length < probe.bars.length,
    estimatedRows: Math.min(height, estimateUsageBlocksRows(fallbackBlocks, 0, fallback.hiddenCount > 0, innerBudget) + (readings.length === 0 ? 1 : 0)),
  };
}

type MeterMetrics = {
  colWidth: number;
  labelWidth: number;
  barWidth: number;
  showUsed: boolean;
  showReset: boolean;
};

function computeMeterMetrics(bars: readonly UsageBarEntry[], colWidth: number): MeterMetrics {
  const labelWidth = Math.max(4, ...bars.map(bar => bar.shortLabel.length + 2));
  const pctWidth = 9; // "100% left"
  const usedWidth = 11; // " (100% used)"
  const hasAnyReset = bars.some(bar => !!formatCompactReset(bar.window));

  // Keep a uniform bar width across every row so bars and labels align cleanly.
  const fixedBase = labelWidth + 1 + pctWidth;
  let barWidth = 0;
  let showUsed = false;
  let showReset = false;

  if (colWidth >= 66) {
    barWidth = 20;
    showUsed = true;
    showReset = hasAnyReset;
  } else if (colWidth >= 46) {
    barWidth = 20;
    showUsed = !hasAnyReset && colWidth - fixedBase - barWidth - 1 >= usedWidth;
    showReset = hasAnyReset && colWidth - fixedBase - barWidth - 1 >= 7;
  } else {
    const reserveReset = hasAnyReset && colWidth >= 34 ? 9 : 0;
    const available = colWidth - fixedBase - reserveReset - 1;
    barWidth = available >= 4 ? Math.min(20, available) : Math.max(0, Math.min(20, colWidth - fixedBase - 1));
    if (barWidth < 4) barWidth = 0;
    const remaining = colWidth - fixedBase - (barWidth > 0 ? barWidth + 1 : 0);
    showReset = hasAnyReset && remaining >= 7;
  }

  return { colWidth, labelWidth, barWidth, showUsed, showReset };
}

function MeterRow({
  bar,
  metrics,
}: {
  bar: UsageBarEntry;
  metrics: MeterMetrics;
}) {
  const theme = useTheme();
  const labelText = `[${bar.shortLabel}]`.padEnd(metrics.labelWidth);
  const pctNum = String(Math.round(bar.remainingPercent)).padStart(3);
  const pctText = `${pctNum}% left`;
  const usedNum = String(Math.round(bar.usedPercent)).padStart(2);
  const usedText = `(${usedNum}% used)`;
  const reset = metrics.showReset ? formatCompactReset(bar.window) : undefined;
  const barColor = bar.remainingPercent < 10 ? theme.error : bar.remainingPercent < 25 ? theme.warning : theme.success;

  const blocks = metrics.barWidth > 0 ? Math.round((bar.remainingPercent / 100) * metrics.barWidth) : 0;
  const empty = Math.max(0, metrics.barWidth - blocks);

  return (
    <Box width={metrics.colWidth} overflowX="hidden">
      <Text wrap="truncate-end">
        <Text color={theme.muted} bold>{labelText}</Text>
        {metrics.barWidth > 0 ? (
          <>
            {" "}
            <Text color={barColor}>{"█".repeat(blocks)}</Text>
            <Text color={theme.border}>{"░".repeat(empty)}</Text>
          </>
        ) : null}
        {" "}
        <Text color={barColor} bold>{pctText}</Text>
        {metrics.showUsed ? <Text color={theme.dim}> {usedText}</Text> : null}
        {reset ? <Text color={theme.muted}> · {reset}</Text> : null}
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

function GroupSection({ block, metrics, marginTop = 0 }: { block: GroupBlock; metrics: MeterMetrics; marginTop?: number }) {
  const theme = useTheme();
  if (block.kind === "bars") {
    return (
      <Box flexDirection="column" width={metrics.colWidth} marginTop={marginTop}>
        <Text wrap="truncate-end">
          <Text color={theme.secondary} bold>◈ {block.title}</Text>
          {block.stale ? <Text color={theme.dim}> · cached</Text> : null}
        </Text>
        {block.bars.map(bar => (
          <MeterRow key={bar.key} bar={bar} metrics={metrics} />
        ))}
      </Box>
    );
  }
  return (
    <Box flexDirection="column" width={metrics.colWidth} marginTop={marginTop}>
      <Text color={theme.secondary} bold wrap="truncate-end">◈ {block.title}</Text>
      <Text color={theme.dim} wrap="truncate-end">{block.message}</Text>
    </Box>
  );
}

export const UsageBar = memo(function UsageBar({
  providers,
  limits,
  error,
  width,
  height,
  display,
  activeRoute,
  marginTop = 0,
  focused = false,
}: {
  providers?: AgentUsage[];
  limits?: UsageLimits;
  error?: string;
  width?: number;
  height?: number;
  display?: UsageDisplayConfig;
  activeRoute?: Pick<Route, "agent" | "model">;
  marginTop?: number;
  focused?: boolean;
}) {
  const theme = useTheme();
  if (display?.mode === "off") return null;

  const pending = providers === undefined && limits === undefined && error === undefined;
  const readings: AgentUsage[] = providers ?? (pending ? [] : [{ agent: "codex", limits, error }]);
  const { selected, blocks, groupGap, shownBars, hiddenByHeight } = resolveUsageLayout(readings, { width, height, display, activeRoute });
  const innerWidth = Math.max(16, (width ?? 80) - 4);
  const metrics = computeMeterMetrics(selected.bars, innerWidth);
  const maxContentRows = height !== undefined ? Math.max(1, height - 2) : undefined;
  const missingPinned = display?.mode === "pinned"
    ? (display.pinned ?? []).filter(key => !selected.allBars.some(bar => bar.key === key)).length
    : 0;

  const displayLimit = display?.maxBars !== undefined && selected.allBars.length > selected.bars.length
    ? ` · max ${display.maxBars}`
    : "";
  const pinnedNote = display?.mode === "pinned"
    ? missingPinned > 0 ? ` · ${missingPinned} pinned ${missingPinned === 1 ? "window" : "windows"} unavailable` : ""
    : "";
  const footerText = selected.hiddenCount > 0 || hiddenByHeight || missingPinned > 0
    ? innerWidth < 38
      ? `${shownBars}/${selected.allBars.length}${displayLimit}${pinnedNote} · /usage`
      : `${selected.mode === "pinned" ? "Pinned" : "Smart"} · ${shownBars}/${selected.allBars.length} shown${displayLimit}${pinnedNote} · /usage`
    : undefined;
  const showFooter = !!footerText && (maxContentRows === undefined || maxContentRows >= 3);

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={focused ? theme.focus : theme.border} paddingX={1} width={width} maxHeight={height} overflowY="hidden" marginTop={marginTop}>
      {blocks.map((block, index) => (
        <GroupSection key={block.id} block={block} metrics={metrics} marginTop={index > 0 ? groupGap : 0} />
      ))}
      {pending ? <Text color={theme.dim} wrap="truncate-end">Loading usage…</Text> : null}
      {providers?.length === 0 ? <Text color={theme.dim} wrap="truncate-end">No installed agents; check /agents</Text> : null}
      {showFooter ? <Text color={theme.dim} wrap="truncate-end">{footerText}</Text> : null}
    </Box>
  );
});
