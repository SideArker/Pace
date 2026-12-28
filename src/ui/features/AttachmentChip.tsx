import React from "react";
import { Box, Text } from "ink";
import { imageDisplayLabel, type ImageAttachment } from "../../shared/attachments.js";
import { useTheme } from "../theme/tokens.js";

export function AttachmentChip({
  attachment,
  focused = false,
  compact = false,
}: {
  attachment: ImageAttachment;
  focused?: boolean;
  compact?: boolean;
}) {
  const theme = useTheme();
  const label = compact ? `[Image #${attachment.number}]` : imageDisplayLabel(attachment);
  const color = attachment.missing
    ? theme.error
    : focused
      ? theme.focus
      : theme.accent;
  return (
    <Text
      bold={focused}
      color={color}
      backgroundColor={focused ? theme.badgeBg : undefined}
    >
      {label}
    </Text>
  );
}

export function AttachmentChipRow({
  attachments,
  focusedIndex,
  compact = false,
  hint,
  width,
}: {
  attachments: readonly ImageAttachment[];
  focusedIndex?: number;
  compact?: boolean;
  hint?: string;
  width?: number;
}) {
  const theme = useTheme();
  if (!attachments.length) return null;
  return (
    <Box flexDirection="row" gap={1} width={width} height={1} overflowX="hidden" overflowY="hidden">
      {attachments.map((att, index) => (
        <Box key={att.id} flexShrink={0}>
          <AttachmentChip
            attachment={att}
            focused={focusedIndex === index}
            compact={compact}
          />
        </Box>
      ))}
      {hint ? <Box flexShrink={1} minWidth={0}><Text color={theme.dim} wrap="truncate-end">{hint}</Text></Box> : null}
    </Box>
  );
}
