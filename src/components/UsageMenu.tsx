import { Box, Text } from "ink";
import { agentLabel } from "../shared/agents.js";
import { useTheme } from "../shared/colors.js";
import type { Route, UsageDisplayConfig } from "../shared/types.js";
import {
  flattenUsageBars,
  formatCompactReset,
  selectUsageBars,
  type AgentUsage,
  type UsageBarEntry,
} from "../integrations/usage.js";
import { menuWindow } from "./conversation-menu-utils.js";

export type UsageMenuItem =
  | { kind: "mode"; mode: "smart" | "off" }
  | { kind: "bar"; bar: UsageBarEntry };

export function usageMenuItems(providers?: readonly AgentUsage[]): UsageMenuItem[] {
  return [
    { kind: "mode", mode: "smart" },
    { kind: "mode", mode: "off" },
    ...flattenUsageBars(providers).map(bar => ({ kind: "bar" as const, bar })),
  ];
}

export function UsageMenu({
  providers,
  display,
  activeRoute,
  selectedIndex,
  width = 80,
  maxVisible = 8,
}: {
  providers?: AgentUsage[];
  display?: UsageDisplayConfig;
  activeRoute?: Pick<Route, "agent" | "model">;
  selectedIndex: number;
  width?: number;
  maxVisible?: number;
}) {
  const theme = useTheme();
  const mode = display?.mode ?? "smart";
  const items = usageMenuItems(providers);
  const allBars = flattenUsageBars(providers);
  const smartKeys = new Set(
    selectUsageBars(providers, { display: { mode: "smart", ...(display?.maxBars !== undefined ? { maxBars: display.maxBars } : {}) }, activeRoute }).bars.map(bar => bar.key),
  );
  const pinnedSet = new Set(display?.pinned ?? []);
  const errors = (providers ?? []).filter(item => !!item.error && !item.limits);

  const clampedIndex = Math.max(0, Math.min(selectedIndex, Math.max(0, items.length - 1)));
  const { start, end } = menuWindow(items.length, clampedIndex, maxVisible);
  const visible = items.slice(start, end);
  const innerWidth = Math.max(24, width - 4);
  const nameColWidth = Math.min(18, Math.max(10, ...allBars.map(bar => `${bar.groupLabel} ${bar.shortLabel}`.length)));
  const barWidth = innerWidth >= 56 ? 14 : innerWidth >= 42 ? 10 : 0;
  const showReset = innerWidth >= 50;

  const modeSummary = mode === "off"
    ? "Off"
    : mode === "pinned"
      ? `Pinned (${pinnedSet.size})`
      : "Smart";

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.secondary} paddingX={1} width={width} marginBottom={1}>
      <Text wrap="truncate-end">
        <Text color={theme.secondary} bold>◈ Usage</Text>
        <Text color={theme.dim}> · {modeSummary}</Text>
      </Text>

      {visible.map((item, offset) => {
        const index = start + offset;
        const selected = index === clampedIndex;
        if (item.kind === "mode") {
          const active = mode === item.mode;
          const label = item.mode === "smart" ? "Smart" : "Off  ";
          const desc = item.mode === "smart"
            ? `Follow active convo + low quotas (<25%), ${display?.maxBars === undefined ? "fits available space" : `up to ${display.maxBars} bars`}`
            : "Hide usage dock";
          return (
            <Box key={item.mode} width={innerWidth} overflowX="hidden">
              <Text wrap="truncate-end">
                <Text color={selected ? theme.secondary : theme.dim}>{selected ? "❯ " : "  "}</Text>
                <Text color={active ? theme.success : theme.dim}>{active ? "●" : "○"}</Text>
                {" "}
                <Text color={selected ? theme.primary : active ? undefined : theme.muted} bold={selected || active}>
                  {label}
                </Text>
                <Text color={theme.dim}>  {desc}</Text>
              </Text>
            </Box>
          );
        }

        const { bar } = item;
        const isPinned = pinnedSet.has(bar.key);
        const isSmart = smartKeys.has(bar.key);
        const marker = mode === "pinned"
          ? isPinned ? "[✓]" : "[ ]"
          : mode === "smart"
            ? isSmart ? "[★]" : "[ ]"
            : "[ ]";
        const markerColor = mode === "pinned"
          ? isPinned ? theme.success : theme.dim
          : mode === "smart" && isSmart ? theme.secondary : theme.dim;
        const barColor = bar.remainingPercent < 10 ? theme.error : bar.remainingPercent < 25 ? theme.warning : theme.success;
        const name = `${bar.groupLabel} ${bar.shortLabel}`.padEnd(nameColWidth);
        const pctText = `${String(Math.round(bar.remainingPercent)).padStart(3)}% left`;
        const reset = showReset ? formatCompactReset(bar.window) : undefined;
        const blocks = barWidth > 0 ? Math.round((bar.remainingPercent / 100) * barWidth) : 0;
        const empty = Math.max(0, barWidth - blocks);

        return (
          <Box key={bar.key} width={innerWidth} overflowX="hidden">
            <Text wrap="truncate-end">
              <Text color={selected ? theme.secondary : theme.dim}>{selected ? "❯ " : "  "}</Text>
              <Text color={markerColor} bold={selected}>{marker}</Text>
              {" "}
              <Text color={selected ? theme.primary : undefined} bold={selected}>{name}</Text>
              {barWidth > 0 ? (
                <>
                  {" "}
                  <Text color={barColor}>{"█".repeat(blocks)}</Text>
                  <Text color={theme.border}>{"░".repeat(empty)}</Text>
                </>
              ) : null}
              {" "}
              <Text color={barColor} bold>{pctText}</Text>
              {reset ? <Text color={theme.muted}> · {reset}</Text> : null}
            </Text>
          </Box>
        );
      })}

      {!allBars.length ? (
        <Text color={theme.dim} wrap="truncate-end">
          {providers === undefined
            ? "Loading usage…"
            : providers.length === 0
              ? "No installed agents; check /agents"
              : "No quota bars available right now."}
        </Text>
      ) : null}
      {errors.map(item => (
        <Text key={item.agent} color={theme.dim} wrap="truncate-end">
          {agentLabel(item.agent)}: {item.error}
        </Text>
      ))}
      {items.length > maxVisible ? (
        <Text color={theme.dim}>{start + 1}–{end} of {items.length}</Text>
      ) : null}
      <Text color={theme.dim} wrap="truncate-end">
        {innerWidth < 44 ? "↑/↓ · Enter toggle · Esc close" : "↑/↓ move · Enter select/toggle · Esc close"}
      </Text>
    </Box>
  );
}
