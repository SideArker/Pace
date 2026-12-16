import React from "react";
import { Box, Text } from "ink";
import { useTheme } from "../theme/tokens.js";

export function Dialog({ title, tone = "focus", width, children, footer }: {
  title: string;
  tone?: "focus" | "warning" | "error";
  width?: number;
  children: React.ReactNode;
  footer?: React.ReactNode;
}) {
  const theme = useTheme();
  const borderColor = tone === "warning" ? theme.warning : tone === "error" ? theme.error : theme.borderFocus;
  const titleColor = tone === "warning" ? theme.warning : tone === "error" ? theme.error : theme.focus;
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={borderColor} paddingX={1} width={width}>
      <Text color={titleColor} bold>{title}</Text>
      <Box flexDirection="column">{children}</Box>
      {footer ? (
        <Box marginTop={0}>
          {typeof footer === "string" ? <Text color={theme.muted}>{footer}</Text> : footer}
        </Box>
      ) : null}
    </Box>
  );
}
