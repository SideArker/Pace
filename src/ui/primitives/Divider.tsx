import { Box, Text } from "ink";
import { useTheme } from "../theme/tokens.js";

export function Divider({ width, char = "─", label }: { width: number; char?: string; label?: string }) {
  const theme = useTheme();
  const safeWidth = Math.max(1, width);
  if (!label) {
    return <Text color={theme.border} wrap="truncate">{char.repeat(safeWidth)}</Text>;
  }
  const text = ` ${label} `;
  const remaining = Math.max(0, safeWidth - text.length);
  const left = Math.min(2, remaining);
  const right = Math.max(0, remaining - left);
  return (
    <Box width={safeWidth}>
      <Text color={theme.border} wrap="truncate">
        {char.repeat(left)}
        <Text color={theme.muted}>{text}</Text>
        {char.repeat(right)}
      </Text>
    </Box>
  );
}
