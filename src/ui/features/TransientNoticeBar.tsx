import React from "react";
import { Box, Text } from "ink";
import { useTheme } from "../theme/tokens.js";

export type TransientNotice = {
  id: number;
  severity: "info" | "success" | "warning" | "error";
  text: string;
  sessionId?: string;
};

export function TransientNoticeBar({
  notice,
  width,
}: {
  notice?: TransientNotice;
  width: number;
}) {
  const theme = useTheme();
  if (!notice) return null;
  const icon = notice.severity === "success"
    ? "✓"
    : notice.severity === "warning"
      ? "⚠"
      : notice.severity === "error"
        ? "✖"
        : "ℹ";
  const color = notice.severity === "success"
    ? theme.success
    : notice.severity === "warning"
      ? theme.warning
      : notice.severity === "error"
        ? theme.error
        : theme.primary;
  return (
    <Box width={width} flexShrink={0} gap={1}>
      <Text color={color} bold>{icon}</Text>
      <Text color={color === theme.primary ? theme.foreground : color} wrap="truncate">
        {notice.text}
      </Text>
    </Box>
  );
}
