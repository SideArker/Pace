import { Text } from "ink";
import { useTheme } from "../theme/tokens.js";

export type BadgeTone = "accent" | "success" | "warning" | "error" | "muted" | "info";

export function StatusBadge({ label, tone = "info", pill = false }: {
  label: string;
  tone?: BadgeTone;
  pill?: boolean;
}) {
  const theme = useTheme();
  const color = tone === "success"
    ? theme.success
    : tone === "warning"
      ? theme.warning
      : tone === "error"
        ? theme.error
        : tone === "accent"
          ? theme.accent
          : tone === "muted"
            ? theme.muted
            : theme.primary;
  if (pill) {
    const bg = tone === "warning" ? theme.warning : tone === "accent" ? theme.badgeBg : color;
    const fg = tone === "warning" ? theme.panel ?? theme.background : theme.badgeText ?? theme.foreground;
    return <Text backgroundColor={bg} color={fg} bold>{` ${label} `}</Text>;
  }
  return <Text color={color} bold={tone !== "muted"}>{label}</Text>;
}
