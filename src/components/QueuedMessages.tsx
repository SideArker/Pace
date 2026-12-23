import { memo } from "react";
import { useTheme } from "../shared/colors.js";
import { Box, Text } from "ink";
import { menuWindow } from "./conversation-menu-utils.js";

export const QueuedMessages = memo(function QueuedMessages({
  prompts,
  width,
  maxItems = 5,
  marginTop = 0,
  focused = false,
  selectedIndex = 0,
}: {
  prompts: readonly string[];
  width?: number;
  maxItems?: number;
  marginTop?: number;
  focused?: boolean;
  selectedIndex?: number;
}) {
  const theme = useTheme();
  if (!prompts.length) return null;
  const clampedIndex = prompts.length ? Math.min(Math.max(0, selectedIndex), prompts.length - 1) : 0;
  const { start, end } = menuWindow(prompts.length, focused ? clampedIndex : 0, Math.max(1, maxItems));
  const visible = prompts.slice(start, end);
  const showHints = width === undefined || width >= 50;
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={focused ? theme.focus : theme.border} paddingX={1} width={width} marginTop={marginTop}>
      <Text color={theme.warning} bold wrap="truncate">
        ◈ Queued messages ({prompts.length}){focused ? <Text color={theme.focus}> · Enter edit/steer</Text> : showHints ? <Text color={theme.muted} dimColor> · ↓ picker · → queue · Alt+M/S steer · Alt+Del remove</Text> : null}
      </Text>
      {visible.map((prompt, index) => {
        const globalIndex = start + index;
        const selected = focused && globalIndex === clampedIndex;
        return (
          <Box key={globalIndex} gap={1}>
            <Box flexShrink={0}><Text color={selected ? theme.focus : theme.warning}>{selected ? "▶" : `${globalIndex + 1}.`}</Text></Box>
            <Text color={selected ? theme.primary : theme.muted} bold={selected} wrap="truncate">{prompt.replace(/\s+/g, " ").trim()}</Text>
          </Box>
        );
      })}
      {prompts.length > visible.length ? (
        <Text color={theme.dim} wrap="truncate">
          {focused ? `${start + 1}–${end} of ${prompts.length}` : `+${prompts.length - visible.length} more queued`}
        </Text>
      ) : null}
    </Box>
  );
});
