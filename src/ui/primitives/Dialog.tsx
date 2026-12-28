import React from "react";
import { Box, Text } from "ink";
import { useTheme } from "../theme/tokens.js";
import { Divider } from "./Divider.js";

export function Dialog({
  title,
  subtitle,
  tone = "focus",
  width,
  maxHeight,
  showClose = false,
  divider = false,
  headerRight,
  children,
  footer,
}: {
  title: string;
  subtitle?: string;
  tone?: "focus" | "warning" | "error";
  width?: number;
  maxHeight?: number;
  showClose?: boolean;
  divider?: boolean;
  headerRight?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
}) {
  const theme = useTheme();
  const borderColor = tone === "warning" ? theme.warning : tone === "error" ? theme.error : theme.borderFocus;
  const titleColor = tone === "warning" ? theme.warning : tone === "error" ? theme.error : theme.focus;
  const innerWidth = width !== undefined ? Math.max(1, width - 4) : undefined;
  const hasHeaderRight = headerRight !== undefined || showClose;
  return (
    <Box
      flexDirection="column"
      flexShrink={0}
      borderStyle="round"
      borderColor={borderColor}
      paddingX={1}
      width={width}
      maxHeight={maxHeight}
      overflowY={maxHeight !== undefined ? "hidden" : undefined}
    >
      <Box flexDirection="row" justifyContent="space-between" width={innerWidth} flexShrink={0}>
        <Box flexDirection="row" gap={1} flexShrink={1}>
          <Text color={titleColor} bold wrap="truncate-end">{title}</Text>
          {subtitle ? <Text color={theme.muted} wrap="truncate-end">{subtitle}</Text> : null}
        </Box>
        {hasHeaderRight ? (
          <Box flexShrink={0}>
            {headerRight ?? <Text color={theme.muted}>×</Text>}
          </Box>
        ) : null}
      </Box>
      {divider && innerWidth !== undefined ? (
        <Box flexShrink={0}>
          <Divider width={innerWidth} />
        </Box>
      ) : null}
      <Box flexDirection="column" flexShrink={1} minHeight={0} overflowY={maxHeight !== undefined ? "hidden" : undefined}>
        {children}
      </Box>
      {footer ? (
        <Box marginTop={0} flexShrink={0}>
          {typeof footer === "string" ? <Text color={theme.muted} wrap="truncate-end">{footer}</Text> : footer}
        </Box>
      ) : null}
    </Box>
  );
}
