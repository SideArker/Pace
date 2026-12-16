import { Box, Text } from "ink";
import { useTheme } from "../theme/tokens.js";

export function KeyHint({ keys, label, active = false }: {
  keys: string;
  label: string;
  active?: boolean;
}) {
  const theme = useTheme();
  return (
    <Box gap={1}>
      <Text color={active ? theme.focus : theme.primary} bold>{keys}</Text>
      <Text color={theme.muted}>{label}</Text>
    </Box>
  );
}

export function KeyHintRow({ items }: { items: readonly { keys: string; label: string; active?: boolean }[] }) {
  const theme = useTheme();
  return (
    <Box flexDirection="row" flexWrap="wrap" gap={1}>
      {items.map((item, idx) => (
        <Box key={`${item.keys}:${item.label}`} flexDirection="row" gap={1}>
          {idx > 0 ? <Text color={theme.subtle}>·</Text> : null}
          <KeyHint keys={item.keys} label={item.label} active={item.active} />
        </Box>
      ))}
    </Box>
  );
}
