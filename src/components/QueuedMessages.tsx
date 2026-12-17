import { useTheme } from "../shared/colors.js";
import { Box, Text } from "ink";

export function QueuedMessages({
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
  const visible = prompts.slice(0, maxItems);
  const showHints = width === undefined || width >= 50;
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={focused ? theme.focus : theme.border} paddingX={1} width={width} marginTop={marginTop}>
      <Text color={theme.warning} bold wrap="truncate">
        ◈ Queued messages ({prompts.length}){focused ? <Text color={theme.focus}> · Enter edit/steer</Text> : showHints ? <Text color={theme.muted} dimColor> · ↓ picker · → queue · Alt+M/S steer · Alt+Del remove</Text> : null}
      </Text>
      {visible.map((prompt, index) => {
        const selected = focused && index === Math.min(selectedIndex, visible.length - 1);
        return (
          <Box key={index} gap={1}>
            <Box flexShrink={0}><Text color={selected ? theme.focus : theme.warning}>{selected ? "▶" : `${index + 1}.`}</Text></Box>
            <Text color={selected ? theme.primary : theme.muted} bold={selected} wrap="truncate">{prompt.replace(/\s+/g, " ").trim()}</Text>
          </Box>
        );
      })}
      {prompts.length > visible.length ? <Text color={theme.dim}>+{prompts.length - visible.length} more queued</Text> : null}
    </Box>
  );
}
