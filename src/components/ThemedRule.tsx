import { Text } from "ink";
import { useTheme } from "../shared/colors.js";

export function ThemedRule({ width, char = "─" }: { width: number; char?: string }) {
  const theme = useTheme();
  return <Text color={theme.border} wrap="truncate">{char.repeat(Math.max(1, width))}</Text>;
}
