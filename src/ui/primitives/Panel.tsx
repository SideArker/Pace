import React from "react";
import { Box, Text } from "ink";
import { useTheme } from "../theme/tokens.js";

export function Panel({ width, height, title, badge, focused = false, children, footer, actions }: {
  width: number;
  height: number;
  title?: string;
  badge?: React.ReactNode;
  focused?: boolean;
  children: React.ReactNode;
  footer: React.ReactNode;
  actions?: React.ReactNode;
}) {
  const theme = useTheme();
  const contentWidth = Math.max(1, width - 2);
  const isBoxFooter = React.isValidElement(footer) && footer.type !== React.Fragment && footer.type !== Text;
  return (
    <Box flexDirection="column" width={width} height={Math.max(1, height)} paddingX={1} overflowY="hidden">
      {title ? (
        <Box flexDirection="row" justifyContent="space-between" flexShrink={0} width={contentWidth} marginBottom={0}>
          <Text color={focused ? theme.focus : theme.foreground} bold>{title}</Text>
          {badge ?? null}
        </Box>
      ) : null}
      <Box flexDirection="column" flexGrow={1} flexShrink={1} minHeight={0} overflowY="hidden">
        {children}
      </Box>
      {actions ? <Box flexDirection="column" flexShrink={0} width={contentWidth}>{actions}</Box> : null}
      <Box flexDirection="column" flexShrink={0} width={contentWidth}>
        {isBoxFooter ? footer : <Text color={theme.muted} dimColor={!theme.muted}>{footer}</Text>}
      </Box>
    </Box>
  );
}
