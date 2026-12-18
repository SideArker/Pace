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

export function usageBarMaxBars(width?: number, height?: number, configuredMax = DEFAULT_USAGE_MAX_BARS): number {
  void width;
  if (height !== undefined && height < 6) {
    return 1;
  }
  if (height !== undefined && height < 22) {
    return Math.min(configuredMax, 2);
  }
  return configuredMax;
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

function GroupSection({ block, metrics }: { block: GroupBlock; metrics: MeterMetrics }) {
  const theme = useTheme();
  if (block.kind === "bars") {
    return (
      <Box flexDirection="column" width={metrics.colWidth}>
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
    <Box flexDirection="column" width={metrics.colWidth}>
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

  const readings: AgentUsage[] = providers ?? [{ agent: "codex", limits, error }];
  const maxBars = usageBarMaxBars(width, height, display?.maxBars ?? DEFAULT_USAGE_MAX_BARS);
  const selected = selectUsageBars(readings, { display, activeRoute, maxBars });
  const blocks = buildGroupBlocks(readings, selected.bars);
  const innerWidth = Math.max(16, (width ?? 80) - 4);
  const metrics = computeMeterMetrics(selected.bars, innerWidth);
  const maxContentRows = height !== undefined && height < 10 ? Math.max(1, height - 2) : undefined;
  const boundedBlocks: GroupBlock[] = [];
  if (maxContentRows !== undefined) {
    let used = 0;
    for (const block of blocks) {
      if (used >= maxContentRows) break;
      if (block.kind === "bars") {
        const room = maxContentRows - used;
        if (room < 2 && boundedBlocks.length > 0) break;
        const bars = block.bars.slice(0, Math.max(1, room - 1));
        boundedBlocks.push({ ...block, bars });
        used += 1 + bars.length;
      } else {
        if (maxContentRows - used < 2 && boundedBlocks.length > 0) break;
        boundedBlocks.push(block);
        used += 2;
      }
    }
  } else {
    boundedBlocks.push(...blocks);
  }
  const hiddenByHeight = maxContentRows !== undefined && boundedBlocks.length < blocks.length;

  const footerText = selected.hiddenCount > 0 || hiddenByHeight
    ? innerWidth < 38
      ? `${selected.bars.length}/${selected.allBars.length} · /usage`
      : `${selected.mode === "pinned" ? "Pinned" : "Smart"} · ${selected.bars.length}/${selected.allBars.length} shown · /usage`
    : undefined;
  const showFooter = !!footerText && (maxContentRows === undefined || maxContentRows >= 3);

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={focused ? theme.focus : theme.border} paddingX={1} width={width} marginTop={marginTop}>
      {boundedBlocks.map(block => (
        <GroupSection key={block.id} block={block} metrics={metrics} />
      ))}
      {providers?.length === 0 ? <Text color={theme.dim} wrap="truncate-end">No installed agents; check /agents</Text> : null}
      {showFooter ? <Text color={theme.dim} wrap="truncate-end">{footerText}</Text> : null}
    </Box>
  );
}
