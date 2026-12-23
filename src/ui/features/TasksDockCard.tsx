import { memo } from "react";
import { Box, Text } from "ink";
import { menuWindow } from "../../components/conversation-menu-utils.js";
import { useTheme } from "../theme/tokens.js";
import type { PlanTaskSummary } from "./live-tasks.js";

/**
 * Contextual ACP plan progress card matching the P06 Tasks mockup.
 * Hidden automatically when no meaningful plan items exist.
 */
export const TasksDockCard = memo(function TasksDockCard({
  summary,
  width,
  maxItems = 5,
  focused = false,
  selectedIndex = 0,
}: {
  summary?: PlanTaskSummary;
  width?: number;
  maxItems?: number;
  focused?: boolean;
  selectedIndex?: number;
}) {
  const theme = useTheme();
  if (!summary || !summary.items.length) return null;

  const clampedIndex = Math.min(Math.max(0, selectedIndex), summary.items.length - 1);
  const { start, end } = menuWindow(summary.items.length, focused ? clampedIndex : 0, Math.max(1, maxItems));
  const visible = summary.items.slice(start, end);
  const hiddenCount = Math.max(0, summary.items.length - visible.length);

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
          {summary.title}
        </Text>
        <Text color={theme.muted} dimColor>
          {summary.doneCount}/{summary.totalCount}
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
          {focused ? `${start + 1}–${end} of ${summary.items.length} · /tasks` : `+${hiddenCount} more tasks · /tasks`}
        </Text>
      ) : null}
    </Box>
  );
});
