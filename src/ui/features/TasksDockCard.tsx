import { memo } from "react";
import { Box, Text } from "ink";
import { menuWindow } from "../../components/conversation-menu-utils.js";
import { useTheme } from "../theme/tokens.js";
import type { ActiveTaskCounts, PlanTaskSummary } from "./live-tasks.js";

function formatActiveSummary(counts?: ActiveTaskCounts): string | undefined {
  if (!counts || counts.total === 0) return undefined;
  const parts: string[] = [];
  if (counts.subagents > 0) parts.push(`${counts.subagents} subagent${counts.subagents === 1 ? "" : "s"}`);
  if (counts.shells > 0) parts.push(`${counts.shells} shell${counts.shells === 1 ? "" : "s"}`);
  if (counts.acpTools > 0) parts.push(`${counts.acpTools} ACP`);
  return `${parts.join(" · ")} · F6`;
}

/**
 * Contextual plan and active-task card matching the P06 Tasks mockup.
 * Hidden automatically when no meaningful plan items or active tasks exist.
 */
export const TasksDockCard = memo(function TasksDockCard({
  summary,
  activeCounts,
  width,
  maxItems = 5,
  focused = false,
  selectedIndex = 0,
}: {
  summary?: PlanTaskSummary;
  activeCounts?: ActiveTaskCounts;
  width?: number;
  maxItems?: number;
  focused?: boolean;
  selectedIndex?: number;
}) {
  const theme = useTheme();
  const hasPlan = Boolean(summary && summary.items.length > 0);
  const activeSummary = formatActiveSummary(activeCounts);
  if (!hasPlan && !activeSummary) return null;

  const items = summary?.items ?? [];
  const clampedIndex = items.length ? Math.min(Math.max(0, selectedIndex), items.length - 1) : 0;
  const { start, end } = items.length ? menuWindow(items.length, focused ? clampedIndex : 0, Math.max(1, maxItems)) : { start: 0, end: 0 };
  const visible = items.slice(start, end);
  const hiddenCount = Math.max(0, items.length - visible.length);

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={focused ? theme.focus : theme.border}
      paddingX={1}
      width={width}
      flexShrink={1}
    >
      <Box justifyContent="space-between" width="100%">
        <Text color={theme.accent} bold wrap="truncate">
          {hasPlan ? summary!.title : "Active tasks"}
        </Text>
        <Text color={theme.muted} dimColor>
          {hasPlan ? `${summary!.doneCount}/${summary!.totalCount}` : `${activeCounts!.total} active`}
        </Text>
      </Box>
      {visible.map((item, index) => {
        const globalIndex = start + index;
        const marker = item.completed ? "✓" : item.status === "in_progress" ? "◐" : "○";
        const markerColor = item.completed ? theme.success : item.status === "in_progress" ? theme.accent : theme.dim;
        const selected = focused && globalIndex === clampedIndex;
        const textColor = selected ? theme.primary : item.completed ? theme.muted : theme.dim;
        return (
          <Box key={item.id} gap={1} width="100%">
            <Box flexShrink={0}>
              <Text color={selected ? theme.focus : markerColor}>{selected ? "›" : marker}</Text>
            </Box>
            <Box flexShrink={1} minWidth={0}>
              <Text color={textColor} bold={selected} wrap="truncate">
                {item.text}
              </Text>
            </Box>
          </Box>
        );
      })}
      {hiddenCount > 0 ? (
        <Text color={theme.dim} wrap="truncate">
          {focused ? `${start + 1}–${end} of ${items.length}` : `+${hiddenCount} more · F6`}
        </Text>
      ) : null}
      {activeSummary ? (
        <Text color={theme.accent} wrap="truncate">
          {activeSummary}
        </Text>
      ) : null}
    </Box>
  );
});
